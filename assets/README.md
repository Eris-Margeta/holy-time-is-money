# Assets

| File | Use |
|---|---|
| `hero.svg` | README banner, 1200 x 420. Carries its own background, so it reads on GitHub's light and dark themes. |
| `social-preview.svg` | Source of the repository's social preview, 1280 x 640. |
| `social-preview.png` | Rendered from the SVG; upload under Settings → General → Social preview. |

The mark is a dial. The solid arc is time that did work. The dashed rest of
the ring is waiting and redoing, cut away.

Render the PNG with any headless Chromium:

```sh
chromium --headless --hide-scrollbars --window-size=1280,640 \
  --screenshot=assets/social-preview.png assets/social-preview.svg
```
