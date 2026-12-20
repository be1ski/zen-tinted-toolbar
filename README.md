# Zen Tinted Toolbar

Turn [Zen](https://zen-browser.app/)’s toolbar into a slim strip in the colour of the page, like Arc

<img src="demo.webp" alt="The toolbar's colour follows the page">

Works in the Multiple toolbars layout with the sidebar expanded on the left, Compact Mode off, the bookmarks toolbar hidden and Firefox sidebars closed.

## Install

> [!WARNING]
> The add-on is unsigned, runs with full browser privileges and updates itself from this repository. The settings in step 2 let any unsigned add-on do the same.

1. Download [zen-tinted-toolbar.xpi](https://github.com/be1ski/zen-tinted-toolbar/releases/latest/download/zen-tinted-toolbar.xpi)
2. In `about:config`, set `xpinstall.signatures.required` to `false` and `extensions.experiments.enabled` to `true`
3. Drag the file into Zen

Remove **Zen Tinted Toolbar** in `about:addons`. Restore both settings to their previous values unless another add-on needs them.
