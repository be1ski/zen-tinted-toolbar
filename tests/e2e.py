"""End-to-end check of the add-on against Zen on a throwaway profile under $TMPDIR.

On Linux, put the directory containing the tarball's zen executable on PATH.

From the repository root, with TMPDIR outside the repository:
    uv run -q --with marionette-driver python -I tests/e2e.py [--headful] [scenario ...]
Prints PASS, or a MISMATCH line per failed scenario and exits 1. A setup failure (no Zen, a failed build) prints FAIL
and exits 1, in a partial run too.
After a Zen update, a short smoke check:
    uv run -q --with marionette-driver python -I tests/e2e.py installed geometry solid_blue solid_light \
        separator_light separator_dark icon_tone switch_first_frame
A MISMATCH there, or a "zen-tinted-toolbar: missing" error in the Browser Console naming what Zen no longer has,
points at what the update changed.
"""
import argparse
import http.server
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import zipfile

REPO = pathlib.Path(__file__).resolve().parent.parent
ZEN = "zen" if sys.platform == "linux" else "/Applications/Zen.app/Contents/MacOS/zen"
JS = (REPO / "tests" / "scenarios.js").read_text()
XPI_FILES = sorted(
    ["manifest.json", "schema.json", "parent.js", "background.js", "color.js", "content.js", "toolbar.css", "icon.svg",
     "LICENSE"]
)
ADDON_ID = "zen-tinted-toolbar@be1ski"
LONG_HOST = "l" * (64 - len(".ztt.test")) + ".ztt.test"
DIGIT_HOST = "1" + LONG_HOST[1:]
HOSTS = ",".join(["ztt.test", "www.ztt.test", "a.ztt.test", "xn--80akhbyknj4f.ztt.test", "r.ztt.test", "zta.test", "1.ztt.test",
                  "ztt.test.", LONG_HOST, DIGIT_HOST])

GEOMETRY = {"stripTopRadius": True, "cardTopRadius": True, "stripShadow": True,
            "strip": {"h": 32}, "topGapEqualsRightGap": True, "captionButtons": True, "edgesAligned": True, "pageTop": 33,
            "buttons": {"back-button": {"x": 5, "y": 4, "w": 32, "h": 24, "hit": True},
                        "forward-button": {"x": 42, "y": 4, "w": 32, "h": 24, "hit": True},
                        "stop-reload-button": {"x": 79, "y": 4, "w": 32, "h": 24, "hit": True},
                        "PanelUI-menu-button": {"rightInset": 5, "y": 4, "w": 32, "h": 24, "hit": True},
                        "zen-site-data-icon-button": {"gapToNext": 4, "y": 2, "w": 32, "h": 28, "hit": True}}}

COMPACT = {**{k: v for k, v in GEOMETRY.items() if k not in ("captionButtons", "buttons", "stripTopRadius", "stripShadow")},
           "backButton": {"y": 4, "w": 32, "h": 24, "hit": True}, "forwardAfterBack": 37,
           "colour": {"bg": [51, 102, 204], "tone": "dark", "fallback": False}}

SPLIT = {"stripSpansSplit": True, "gapBelow": "--zen-element-separation", "stripRadiusAll": True,
         "panesKeepRadius": True, "panesKeepShadow": True, "focusOutline": True,
         "colourFollowsFocus": [[51, 102, 204], [204, 51, 51]]}

# Scenario -> expected observation, in run order. Colours match per channel within 2 (alpha scaled to 0-255 first);
# "<=n", ">=n" and "a..b" (both ends included) match a number; everything else matches exactly.
EXPECTED = {
    "installed": {"files": XPI_FILES, "active": True, "attached": True},
    "solid_blue":         {"bg": [51, 102, 204], "tone": "dark", "fallback": False},     # /solid?c=3366cc
    "solid_light":        {"bg": [246, 248, 250], "tone": "light", "fallback": False},  # /solid?c=f6f8fa
    "translucent_header": {"bg": [214, 224, 245], "tone": "light", "fallback": False},  # fixed header rgb(255 255 255/.8) over #3366cc
    "oklch_top":          {"bg": [39, 132, 213], "fallback": False},                    # header background oklch(0.6 0.15 250)
    "gradient_on_color":  {"bg": [51, 102, 204], "fallback": False},                    # linear-gradient over opaque #3366cc
    "image_no_color":     {"fallback": True},                                           # transparent header with a background-image only
    "no_root_bg":         {"bg": [255, 255, 255], "tone": "light", "fallback": False},
    "restricted_now":     {"fallbackAfterLocationMs": "<=100"},       # about:preferences after a coloured page
    "attach_restricted":  {"fallback": True},                         # add-on disabled, about:preferences selected, enabled: no tab switch
    "pdf_timer":          {"keptMs": ">=900", "fallbackMs": "<=1300"}, # /doc.pdf; times from the top-level window STOP
    "select_loaded_unreported": {"keptMs": ">=900", "fallbackMs": "<=1300"},  # /doc.pdf loaded in a background tab while the add-on was disabled, then selected; times from the selection
    "canvas_alpha":       {"bg": [17, 17, 17], "tone": "dark", "fallback": False},  # /canvas: transparent root, body rgb(17 17 17 / .995) on the canvas
    "reload_new_colour":  {"bg": [204, 51, 51]},                      # /seq: first load #3366cc, reload #cc3333
    "fallback_light_dark": {"light": [255, 255, 255, 0.667], "dark": [28, 27, 34, 0.667], "toneLight": "light", "toneDark": "dark"},  # about:preferences, zen.view.window.scheme 1 then 0, system unchanged
    "fallback_follows_space": {"before": "fallback in space S1", "after": "fallback in space S2", "pixelMix": 0.667},  # light scheme set first; two spaces with distinct colours; after Zen's space animation, in both spaces: read a strip pixel, set `#nav-bar.style.backgroundColor = "transparent"` from the test, read the same pixel (the backdrop), restore; strip pixel = 2/3 white over that backdrop pixel ±2, and the two spaces' strip pixels differ
    "scroll_settles":     {"bg": [204, 51, 51], "afterLastScrollMs": "<=300"},  # /scroll: header #cc3333 below y=200
    "inner_scroll":       {"bg": [204, 51, 51], "windowScrollY": 0},           # /inner: overflow:auto box at the top recolours on its own scroll
    "push_state":         {"bg": [204, 51, 51]},                               # /spa
    "fragment":           {"bg": [204, 51, 51]},                               # /frag: #red with :target
    "bfcache_forced":     {"bg": [52, 102, 204], "persisted": True},           # /solid?c=3366cc&bump=1: on persisted pageshow the header becomes rgb(52,102,204); exact, no tolerance
    "switch_first_frame": {"selected": 1, "sync": [246, 248, 250], "nextFrame": [246, 248, 250], "fallback": False},  # read in the first frame that shows the tab's page
    "scheme_change":      {"before": [255, 255, 255], "after": [28, 27, 34]},  # /scheme follows prefers-color-scheme; content override switched, no scroll
    "lazy_tab":           {"fallbackSeen": False, "before": [51, 102, 204], "after": [204, 51, 51]},  # restored lazy tab, server delays 1500ms; fallbackSeen polled every 16ms over the whole delay
    "no_page_falls_back": {"typed": {"fallback": True}, "stoppedFallbackAfterStopMs": "<=100"},  # a new tab with a typed, unsubmitted URL after disable/enable; a new tab for /slow stopped before it commits
    "foreground_tab":     {"fallbackSeen": False, "before": [51, 102, 204], "after": [51, 102, 204]},  # new foreground tab (as a target=_blank link opens) for /slow?c=3366cc, server delays 1500ms; fallbackSeen polled every 16ms until 1200ms after its load (past the 1s timer)
    "focus_resample":     {"bg": [204, 51, 51]},                               # page recolours its header on window focus
    "unknown_then_back":  {"first": [51, 102, 204], "unknown": {"fallback": True}, "again": [51, 102, 204]},  # same document: header swaps to an image-only background, then back; a resize after each change triggers the sample
    "geometry": GEOMETRY,
    "joint_no_shadow":  {"belowSeparator": "page colour", "aboveSeparator": "strip colour"},  # pixels 2px each side of the separator
    "separator_light":  {"sep": [234, 236, 238]},     # #f6f8fa strip with 5% black, composited
    "separator_dark":   {"sep": [61, 110, 207]},      # #3366cc strip with 5% white, composited
    "icon_tone":        {"light": {"icon": [0, 0, 0, 0.55], "disabled": [0, 0, 0, 0.25]},
                         "dark": {"icon": [255, 255, 255, 0.67], "disabled": [255, 255, 255, 0.25]},  # Arc's: 55% black, 67% white
                         "inactiveIconAlpha": 0.25},
    "modes_keep_zen":   {mode: {"modeActive": True, "sameAsDisabled": True} for mode in
                         ["single-toolbar", "compact-hidden-toolbar", "bookmarks", "collapsed-sidebar", "right-side", "customize",
                          "dom-fullscreen", "sidebar-panel", "popup", "little-zen"]},
    "window_fullscreen": {"modeActive": True, "geometry": GEOMETRY, "strip": {"bg": [51, 102, 204], "tone": "dark", "fallback": False}},  # the window fullscreen keeps the strip
    "compact_mode":     {"modeActive": True, "window": {**COMPACT, "corners": "the card's", "shadow": "the card's"}, "dotsInInk": True, "stripSpansSplit": True,
                         "rtlEdgesAligned": True, "rtlStripSpansSplit": True, "rtlButtonsApart": True, "closeKeepsToBox": True,
                         "fullscreen": {**COMPACT, "corners": "square", "shadow": "none"}},  # only the sidebar hidden: keeps the strip
    "palette_identity": {"before": True, "during": True, "pending": False},  # a click opens the palette over ztt.test
    "floating_placeholder": {"placeholder": "rgba(0, 0, 0, 0)", "label": {"shown": True, "text": "ztt.test", "sameText": True, "samePlace": True}},  # Cmd+L floats the field: no Zen pill, the label stays
    "button_hover":     {"hostless": {"labelShown": False, "zoomInInk": True}, **{tone: {"reload": ink, "siteData": ink, "copy": ink, "zoom": ink, "zoomHover": ink[:3] + [0.15]}
                         for tone, ink in [("light", [0, 0, 0, 0.07]), ("dark", [255, 255, 255, 0.07])]}},  # hover background in the strip's ink at Zen's 7%
    "caption_buttons":  {tone: {"glyph": True, "hover": True, "close": True} for tone in ["light", "dark"]},
    "maximized_corner": {"cornerHitsClose": True, "closeBox": True},  # maximized, at the system's scale and at 1.25: the window's top-right pixel hits Close, whose visible box stays put; true on macOS
    "split_vertical":   {**SPLIT, "arrangement": "side by side", "paneGap": "> 0"},
    "split_horizontal": {**SPLIT, "arrangement": "stacked", "paneGap": "> 0"},
    "panel_anchor":     {"PanelUI-menu-button": True, "zen-site-data-icon-button": True},
    "action_fade":      {"inactive": True, "inactiveFaded": True, "disabled": True, "disabledFaded": True},  # an extension's navbar button: Firefox's fade, as with the add-on disabled
    "right_items":      {"unified-extensions-button": {"w": 32, "h": 24, "y": 4, "hit": True, "leftOfSiteData": True},
                         "zen-site-data-icon-button": {"gapToNext": 4, "offDragArea": True}},  # extensions button shown (Zen hides it by default)
    "page_top_clickable": {"pageTop+1": True, "pageTop+3": True, "fieldInStrip": True},  # at the field's centre x
    "host_idle":      {"shown": True, "text": "ztt.test", "centreOffset": 0, "textRect": {"top": 8, "h": 16}, "bgTransparent": True, "valueVisible": False},  # http://www.ztt.test:<port>/path?q=1
    "host_idn":       {"textEqualsDisplayHost": True},          # http://xn--80akhbyknj4f.ztt.test:<port>/path
    # Characters left to right in the host's own order; the 64-char digit-led host on a 400px card cut at its start.
    "host_bidi":      {"digitLed": {"text": "1.ztt.test", "leftToRight": True}, "trailingDot": {"text": "ztt.test.", "leftToRight": True},
                       "cut": {"startHidden": True, "endVisible": True, "leftToRight": True}},
    "host_switch":    {"tabA": "ztt.test", "tabB": "a.ztt.test", "backgroundNav": "a.ztt.test"},  # switch tabs; then a background tab navigates
    "host_hidden":    {"about:preferences": {"shown": False, "bgTransparent": True}, "typed-then-blur": {"shown": False, "bgTransparent": True},
                       "focused": True, "results-open": True, "file": {"shown": False, "bgTransparent": True}},  # focused, not open, and under Zen's palette: the label stays; bgTransparent with the pointer away and over the field
    # SameAsDisabled: same page and action with the add-on disabled; results visible in both before comparing.
    # Idle and focused without the palette: no value and no page actions where Zen (disabled) shows its copy button;
    # Zen's palette shows no page actions.
    "field_like_zen": {"idle": {"valueVisible": False, "noPageActions": True}, "focused": {"valueVisible": False, "pageActions": []},
                       "click": {"resultsVisible": True, "floating": True, "floatingWithoutAddon": False, "resultsTopAsPalette": True, "valueSameAsDisabled": True, "valueVisible": True, "pageActions": []},  # click: Zen's palette, which shows no page actions
                       "cmdL": {"resultsVisible": True, "floating": True, "resultsTopSameAsDisabled": True, "value": "ztt", "valueSameAsDisabled": True, "valueVisible": True}},
    "typed_kept":     {tone: {"value": "draft text", "valueVisible": True, "hostShown": False, "textColour": colour, "bgTransparent": True}
                       for tone, colour in [("light", [0, 0, 0, 0.6]), ("dark", [255, 255, 255, 0.75])]},  # the label's text colour
    "search_mode_idle": {key: {"searchMode": True, "labelShown": False, "valueVisible": True} for key in ["page", "blank"]},  # confirmed, empty query, field left
    "back_from_edit": {"hostShown": True, "text": "ztt.test"},   # focus, Escape, blur
    "identity_after_edit": {"iconChangedWhileEditing": True, "labelIconIsZens": True},  # enabled while the field is edited, then left without navigating
    "auth_prompt":    {"before": "ztt.test", "during": {"hostShown": False, "valueVisible": True, "fieldShowsPromptSite": True},
                       "after": {"hostShown": True, "text": "ztt.test"},  # top-level load of http://zta.test/auth (401) from ztt.test, stopped, prompt cancelled
                       "newTab": {"hostShown": False, "valueVisible": True, "fieldShowsPromptSite": True}},  # a new tab's first load ztt.test/redirect -> zta.test/auth
    "copy_missing":   {"errors": 1},
    "new_tab_pill":   {"idle": {"shown": True, "text": '"Search or Enter URL…"', "font": ["13px", "500"], "h": 24, "offCentre": "<=1", "bg": [0, 0, 0, 0],
                                "colour": [0, 0, 0, 0.6], "slots": 0, "fieldItems": [], "bgTransparent": True, "valueVisible": False}, "hovered": [0, 0, 0, 0.07], "palette": True,
                       "duringPalette": {"shown": True, "text": '"Search or Enter URL…"'}},  # about:blank, light; Arc's wording and type
    "blank_with_opener": {"blank": {"opener": True, "labelShown": False, "pending": False, "value": "about:blank", "valueVisible": True},
                          "loading": {"opener": True, "labelShown": False, "pending": False, "value": "about:blank", "valueVisible": True, "stillLoading": True}},  # window.open from a page: about:blank, then a page answered after 3 s
    "label_icons_painted": {"light": {"identity": "darker", "copy": "darker"}, "dark": {"identity": "lighter", "copy": "lighter"}},  # pixels
    "empty_tab_strip": {"transparent": "true", "strip": [255, 255, 255, 0.6], "page": [255, 255, 255, 0.6]},  # light window scheme
    "side_shadow_seam": {"left": "<=1", "right": "<=1"},
    "navigation_fades": {"end": [204, 51, 51], "intermediates": ">=3", "fadeMs": "60..250"},
    "host_text_centred": {"offCentre": "<=0.05"},
    "switch_with_page": {"mismatchFrames": 0, "end": [204, 51, 51]},
    "instant_cleared": {"afterThrow": False, "afterDisable": [], "logged": True},  # a switch whose repaint throws; ztt-instant set, then disabled
    "placeholder_never_with_host": {"mixedFrames": 0, "fieldFrames": 0, "ends": ["ztt.test", "ztt.test"]},
    "loading_page_host": {"unloaded": ["ztt.test"], "link": ["a.ztt.test"]},  # every label state from the tab's panel to the page
    "pending_host":   {"during": [{"shown": True, "text": "ztt.test", "identity": False, "valueVisible": False}], "after": {"text": "ztt.test", "samePlace": True}},  # every state seen from the Enter to the page
    "typed_while_loading": {"during": {"value": "draft text", "valueVisible": True, "hostShown": False, "loading": True},
                            "loaded": {"value": "draft text", "valueVisible": True, "hostShown": False}},  # the server holds the entered page 3 s
    "copy_while_loading": {"loading": {"zenDisabled": True, "copyShown": False, "centreOffset": 0, "loading": True},
                           "loaded": {"zenDisabled": False, "copyShown": True, "centreOffset": 0}},  # pointer over the label
    "press_hold":     {"held": {"focused": True, "hostShown": True, "bgTransparent": True, "valueVisible": False}, "palette": True},
    "copy_on_hover":  {"hiddenIdle": True, "shownOverText": True, "shownOverButton": True, "clipboard": "http://www.ztt.test:{port}/path?q=1", "clickOnTextOpensPalette": True},
    "idle_buttons":   {"zen-site-data-icon-button": {"visible": True, "panelAnchored": True}, "permissionAnchor": {"visible": True, "w": 32, "h": 24},
                       "anchorTone": {"light": [0, 0, 0, 0.55], "dark": [255, 255, 255, 0.67]}},  # the icons' tone
    "zoom_visible":   {"zoom100": False, "zoom150": True, "centreOffset": 0},
    "narrow_card":    {"cardW": 400, "clearLeft": ">=8", "clearRight": ">=8", "shiftedBeforeCut": True, "endVisible": True},  # 64-char host
    "narrow_zoom":    {"cardW": 400, "clearRight": ">=8", "zoomVisible": True, "zoomBesideCopy": True},
    "narrow_placeholder": {"fullWidth": True, "clearLeft": ">=8", "clearRight": ">=8"},  # about:blank on a card that fits the pill and the clearances
    "sync_swap":        {"sameTabId": True, "swapSeen": True, "sameInnerWindowId": True,
                         "focusedWin": [51, 102, 204], "snapshotWin": [51, 102, 204], "snapshotAfter1500ms": [51, 102, 204],
                         "snapshotLabel": "ztt.test",
                         "afterFocusBack": {"win0": [51, 102, 204], "win1": [51, 102, 204]}},  # distinct colours per window beforehand
    # Zen's about:blank into the giving browser delayed 600 ms; meanwhile the copy's own page there reports purple.
    "swap_into_loaded_copy": {"ownPageAtSwap": True, "copyReported": True, "blankLoaded": True, "strips": [{"bg": [51, 102, 204], "tone": "dark", "fallback": False}], "labels": ["ztt.test"]},
    "swap_close_background": {"snapshot": True, "strip": [51, 102, 204], "label": "ztt.test"},  # B (a.ztt.test, light) closed in the main window
    "swap_receiver_blank": {"fallbackAfterLocationMs": "<=100"},  # the window that received A's document navigates it to about:blank
    "swap_then_blank":  {"keptOnPlaceholder": True, "keptAfterBlankReload": True, "afterNormalPage": [204, 51, 51], "realBlankFallbackMs": "<=100"},  # placeholder, about:blank reloaded in it (still kept), then a normal page, then a real navigation to about:blank
    "swap_restricted":  {"sameInnerWindowId": True, "fallbackAfterSwapMs": "<=100"},  # the other window navigated the synced tab to http://r.ztt.test (restricted by pref, still a remote page, so Zen swaps it), focus back
    "swap_no_report":   {"roundTripMs": "200..900", "keptMs": ">=900", "fallbackAfterSwapMs": "<=1300"},  # received document is /doc.pdf, given back and received again; times from the last receipt
    "private_window":   {"denied": {"clean": True}, "allowed": {"ztt": True, "fallbackTone": "dark"}},
    "disable_clean":    {"fieldListener": 1, "perWindow": {"sheet": False, "attrs": [], "props": [], "label": False, "observers": 0, "urlbarBehaviour": False}, "afterResize": "unchanged"},
    "reenable_many":    {"windows": 3, "cleanBetween": True, "colours": [[51, 102, 204], [204, 51, 51], [246, 248, 250]], "labels": 1},
    "diagnostics":      {"missingNode": {"errors": 1, "clean": True}, "emptyVar": {"errors": 1, "clean": True}, "restrictedPageErrors": 0},
}
EXACT = {"bfcache_forced"}  # compared without the colour tolerance
# A scenario that logs on purpose returns the add-on's console lines it counted itself under this key; they are left out
# of its console check, once each. Any other line of the add-on fails the run.
CONSOLE_EXPECTED = "consoleExpected"
# A headful run's windows share the system clipboard: copy_on_hover leaves its clipboard check out there.
HEADFUL_SKIP = "copy_on_hover's clipboard check, which would write to the system clipboard"


def pdf():
    """A one-page PDF with a correct cross-reference table."""
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
    ]
    out, offsets = b"%PDF-1.4\n", []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode()
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return out


def html(style, body=""):
    return f"<!doctype html><meta charset=utf-8><title>ztt</title><style>{style}</style>{body}"


HEADER = "header { position: fixed; top: 0; left: 0; right: 0; height: 60px; background: %s }"
PDF = pdf()
BUMP = "<script>addEventListener('pageshow', e => { window.persisted = e.persisted; if (e.persisted) document.documentElement.style.background = 'rgb(52, 102, 204)' })</script>"
SPA = "<script>const push = history.pushState; history.pushState = function (...args) { push.apply(this, args); if (location.pathname.endsWith('/red')) document.documentElement.style.background = '#cc3333' }</script>"
FOCUS = "<script>let blurred = false; addEventListener('blur', () => { blurred = true }); addEventListener('focus', () => { if (blurred) document.documentElement.style.background = '#cc3333' })</script>"


def slow(q, seen):
    time.sleep(float(q.get("s", 1.5)))
    return html(f"html {{ background: #{q['c']} }}")


# Test pages; seen counts earlier requests of the same URL.
PAGES = {
    "/solid": lambda q, seen: html(f"html {{ background: #{q['c']} }}", BUMP if q.get("bump") else ""),
    "/translucent": lambda q, seen: html("html { background: #3366cc } " + HEADER % "rgb(255 255 255 / .8)", "<header>"),
    "/oklch": lambda q, seen: html(HEADER % "oklch(0.6 0.15 250)", "<header>"),
    "/gradient": lambda q, seen: html(HEADER % "linear-gradient(90deg, #f00, #0f0) #3366cc", "<header>"),
    "/image": lambda q, seen: html(HEADER % "linear-gradient(90deg, #f00, #0f0)", "<header>"),
    "/noroot": lambda q, seen: html("", "<p>No background."),
    "/doc.pdf": lambda q, seen: (PDF, "application/pdf"),
    "/seq": lambda q, seen: html(f"html {{ background: #{'cc3333' if seen else '3366cc'} }}"),
    "/scroll": lambda q, seen: html(
        "html { background: #3366cc } body { margin: 0; height: 3000px }"
        " #red { position: absolute; top: 200px; left: 0; right: 0; height: 2000px; background: #cc3333 }",
        "<div id=red></div>",
    ),
    "/inner": lambda q, seen: html(
        "html { background: #3366cc } body { margin: 0 } #inner { height: 100vh; overflow: auto }"
        " #inner div { height: 200px } #inner .red { height: 2000px; background: #cc3333 }",
        "<div id=inner><div></div><div class=red></div></div>",
    ),
    "/spa": lambda q, seen: html("html { background: #3366cc }", SPA),
    "/frag": lambda q, seen: html(
        "html { background: #3366cc } #red { position: fixed; top: 0; left: 0; right: 0; height: 60px }"
        " #red:target { background: #cc3333 }",
        "<div id=red></div>",
    ),
    "/scheme": lambda q, seen: html(":root { color-scheme: light dark }"),
    "/slow": slow,
    "/focus": lambda q, seen: html("html { background: #3366cc }", FOCUS),
    "/header": lambda q, seen: html(HEADER % "#3366cc", "<header>"),
    "/path": lambda q, seen: html("html { background: #f6f8fa }"),
    # The canvas takes the body's 0.995-alpha background (the root has none); the top edge is above the body's margin.
    "/canvas": lambda q, seen: html("html { background: transparent } body { margin: 8px; background: rgb(17 17 17 / .995) }", "<p>ztt"),
}
AUTH = "/auth"  # answers 401 with a Basic challenge: a login prompt
REDIRECT = "/redirect"  # answers 302 to its query's "to"


def serve():
    seen = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            if url.path == AUTH:
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Basic realm="ztt"')
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if url.path == REDIRECT:
                self.send_response(302)
                self.send_header("Location", dict(urllib.parse.parse_qsl(url.query))["to"])
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            page = PAGES.get(url.path)
            if not page:
                self.send_error(404)
                return
            count = seen[self.path] = seen.get(self.path, 0) + 1
            result = page(dict(urllib.parse.parse_qsl(url.query)), count - 1)
            body, kind = (result.encode(), "text/html; charset=utf-8") if isinstance(result, str) else result
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            # no-store keeps a page out of the back-forward cache, which the bump page needs
            self.send_header("Cache-Control", "no-cache" if "bump" in url.query else "no-store")
            self.end_headers()
            self.wfile.write(body)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def by_profile(tool, profile, *options):
    """Exit code 1 of pgrep and pkill means no match, not a failure."""
    pattern = re.sub(r"([.\[\](){}*+?^$|\\])", r"\\\1", str(profile))
    done = subprocess.run([tool, *options, "-f", "--", pattern], capture_output=True, text=True)
    if done.returncode not in (0, 1):
        raise RuntimeError(f"{tool} failed with exit code {done.returncode}: {done.stderr.strip()}")
    return done.stdout


def leftovers(profile):
    return by_profile("pgrep", profile).split()


def launch(profile, work, port, headful):
    from marionette_driver.marionette import Marionette

    env = {**os.environ, "MOZ_NO_REMOTE": "1", "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"}
    args = [ZEN, "--no-remote", "--marionette", "--profile", str(profile)]
    if headful:
        env.pop("MOZ_HEADLESS", None)
    else:
        env["MOZ_HEADLESS"] = "1"
        args.insert(1, "--headless")
    with open(work / "zen.log", "a") as log:
        zen = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT, env=env)
    m = Marionette(host="127.0.0.1", port=port, startup_timeout=90, socket_timeout=180)
    m.start_session()
    m.set_context("chrome")
    m.timeout.script = 120
    seen = m.execute_script('return Services.dirsvc.get("ProfD", Ci.nsIFile).path')
    if os.path.realpath(seen) != str(profile):
        raise RuntimeError(f"Marionette reached Zen on {seen}, not {profile}")
    return zen, m


def call(m, name, arg=None):
    return m.execute_async_script(JS, script_args=[name, arg])


def action(m, name, arg=None):
    result = call(m, name, arg)
    if isinstance(result, dict) and "error" in result:
        raise RuntimeError(f"{name}: {result['error']}")
    return result


def matches(expected, got, tolerance=2):
    """A bool matches only a bool (in Python True == 1)."""
    bounds = isinstance(expected, str) and re.fullmatch(r"(\d+)\.\.(\d+)", expected)
    if bounds:
        return matches(f">={bounds[1]}", got) and matches(f"<={bounds[2]}", got)
    if isinstance(expected, str) and expected[:2] in ("<=", ">="):
        if isinstance(got, bool) or not isinstance(got, (int, float)):
            return False
        return got <= float(expected[2:]) if expected[:2] == "<=" else got >= float(expected[2:])
    if isinstance(expected, bool) or isinstance(got, bool):
        return type(expected) is type(got) and expected == got
    if isinstance(expected, dict):
        return isinstance(got, dict) and expected.keys() == got.keys() and all(
            matches(expected[k], got[k], tolerance) for k in expected
        )
    colour = lambda v: isinstance(v, list) and len(v) in (3, 4) and all(
        isinstance(c, (int, float)) and not isinstance(c, bool) for c in v
    )
    if colour(expected) and colour(got) and len(expected) == len(got):
        scaled = lambda v: v[:3] + [v[3] * 255] if len(v) == 4 else v
        return all(abs(e - g) <= tolerance for e, g in zip(scaled(expected), scaled(got)))
    if isinstance(expected, list):
        return isinstance(got, list) and len(expected) == len(got) and all(
            matches(e, g, tolerance) for e, g in zip(expected, got)
        )
    return expected == got


def workdir():
    base = pathlib.Path(os.path.realpath(tempfile.gettempdir()))
    if base == REPO or REPO in base.parents:
        raise SystemExit(f"e2e: the temp dir {base} is inside the repository; set TMPDIR to a directory outside it")
    return pathlib.Path(tempfile.mkdtemp(prefix="ztt-e2e-", dir=base))


def console(m, mark):
    got = action(m, "consoleLog", mark)
    return got["lines"], got["mark"]


def console_after(m):
    """The console after a failed step, or why it could not be read: kept beside the step's error, never in its place."""
    try:
        return console(m, None)[0]
    except Exception as e:
        return [f"console not read: {type(e).__name__}: {e}"]


def without(lines, expected):
    left = list(lines)
    for line in expected:
        if line in left:
            left.remove(line)
    return left


def run(names, headful):
    work = workdir()
    profile, xpi = work / "profile", work / "zen-tinted-toolbar.xpi"
    observations, logged, errors = {}, {}, []
    server = zen = server_port = None
    try:
        server = serve()  # first, so free_port cannot hand out its port
        server_port = server.server_address[1]
        subprocess.run([str(REPO / "build.sh"), str(xpi)], cwd=work, check=True)
        with zipfile.ZipFile(xpi) as archive:
            files = sorted(archive.namelist())
        if files != XPI_FILES:
            raise RuntimeError(f"xpi holds {files}")

        port = free_port()
        prefs = {
            "xpinstall.signatures.required": False,
            "extensions.experiments.enabled": True,
            "browser.shell.checkDefaultBrowser": False,
            "zen.welcome-screen.seen": True,
            "marionette.port": port,
            "network.proxy.type": 0,
            "dom.security.https_first": False,
            "dom.security.https_first_schemeless": False,
            "browser.sessionstore.interval": 600000,
            "network.dns.localDomains": HOSTS,
            "intl.locale.requested": "en-US",
            "zen.view.use-single-toolbar": False,
            "zen.view.sidebar-expanded": True,
            "zen.tabs.vertical.right-side": False,
            "zen.view.compact.enable-at-startup": False,
            "browser.toolbars.bookmarks.visibility": "never",
            "zen.view.window.scheme": 1,
            "zen.window-sync.enabled": True,
            "extensions.webextensions.restrictedDomains": "r.ztt.test",
        }
        profile.mkdir()
        (profile / "user.js").write_text("".join(f'user_pref("{k}", {json.dumps(v)});\n' for k, v in prefs.items()))
        zen, m = launch(profile, work, port, headful)

        # What the first run of the add-on logged is gone after the restart; also read when it did not attach.
        try:
            installed = action(m, "install", str(xpi))
        except Exception:
            logged["(install)"] = console_after(m)
            raise
        logged["(install)"], _ = console(m, None)
        if installed != ADDON_ID:
            raise RuntimeError(f"installed {installed}")
        m.execute_script("Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eForceQuit))")
        m.delete_session(send_request=False)
        deadline = time.monotonic() + 60
        while (zen.poll() is None or leftovers(profile)) and time.monotonic() < deadline:
            time.sleep(0.5)
        if zen.poll() is None or leftovers(profile):
            raise RuntimeError("restart failed")
        zen, m = launch(profile, work, port, headful)

        try:
            ctx = action(m, "setup", {"port": server_port, "headful": headful})
        except Exception:  # also when the add-on did not attach: its own error says why
            logged["(startup)"] = console_after(m)
            raise
        logged["(startup)"], mark = console(m, None)
        for name in names:
            try:
                if name == "installed":
                    observations[name] = {"files": files, **action(m, "apiState")}
                else:
                    observations[name] = call(m, name, ctx)
            except Exception as e:  # a Marionette error, a script timeout included
                observations[name] = {"error": f"{type(e).__name__}: {e}"}
                m.execute_script("return true")  # goes on only while the session still answers
            got = observations[name]
            counted = got.pop(CONSOLE_EXPECTED, []) if isinstance(got, dict) else []
            lines, mark = console(m, mark)
            logged[name] = without(lines, counted)
    except Exception as e:
        errors.append(f"{type(e).__name__}: {e}")
    finally:
        if zen:
            zen.kill()
            zen.wait()
        try:
            by_profile("pkill", profile, "-KILL")
            deadline = time.monotonic() + 10
            while leftovers(profile) and time.monotonic() < deadline:
                time.sleep(0.5)
            if leftovers(profile):
                errors.append(f"processes left on the profile: {leftovers(profile)}")
        except RuntimeError as e:
            errors.append(str(e))
        if server:
            server.shutdown()
    return observations, logged, "; ".join(errors) or None, work, server_port


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--headful", action="store_true", help="run Zen with its windows shown")
    parser.add_argument("scenarios", nargs="*")
    args = parser.parse_args()
    unknown = [n for n in args.scenarios if n not in EXPECTED]
    if unknown:
        parser.error(f"unknown scenario: {' '.join(unknown)}")
    names = [n for n in EXPECTED if not args.scenarios or n in args.scenarios]

    observations, logged, error, work, server_port = run(names, args.headful)
    skipped = f"; skipped: {HEADFUL_SKIP}" if args.headful and "copy_on_hover" in names else ""
    passed = error is None
    if error:
        print(f"FAIL: {error}")
    for phase in ("(install)", "(startup)"):
        if logged.get(phase):
            passed = False
            print(f"MISMATCH {phase}: unexpected console {json.dumps(logged[phase], ensure_ascii=False)}")
    for name in names:
        got = observations.get(name, "no observation")
        expected = json.loads(json.dumps(EXPECTED[name]).replace("{port}", str(server_port)))  # URLs with the server's port
        if sys.platform == "linux" and not args.headful:
            # Headless GTK keeps Zen's 1px top border. Slots are centred in the remaining 31px.
            if name in ("geometry", "window_fullscreen"):
                buttons = expected.get("geometry", expected)["buttons"]
                for button in buttons.values():
                    button["y"] += 0.5
                if name == "window_fullscreen":
                    # In headless GTK fullscreen, the empty caption box keeps the 5px margin
                    # from toolbar.css in addition to the 5px end padding.
                    buttons["PanelUI-menu-button"]["rightInset"] = 10
            elif name == "compact_mode":
                for mode in ("window", "fullscreen"):
                    expected[mode]["backButton"]["y"] += 0.5
            elif name == "right_items":
                expected["unified-extensions-button"]["y"] += 0.5
            elif name == "host_idle":
                expected["textRect"]["top"] += 0.5
        if args.headful and name == "copy_on_hover":
            expected["clipboard"] = "skipped: headful"
        if not matches(expected, got, 0 if name in EXACT else 2):
            passed = False
            print(f"MISMATCH {name}: expected {json.dumps(expected, ensure_ascii=False)}"
                  f" got {json.dumps(got, ensure_ascii=False)}")
        if logged.get(name):
            passed = False
            print(f"MISMATCH {name}: unexpected console {json.dumps(logged[name], ensure_ascii=False)}")
    if not passed:
        print(f"kept {work}{skipped}")
        sys.exit(1)
    shutil.rmtree(work)
    print((f"PASS (partial: {','.join(names)})" if args.scenarios else "PASS") + skipped)


if __name__ == "__main__":
    main()
