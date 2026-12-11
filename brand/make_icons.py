"""Cut the shipping icons out of the source artwork.

brand/icon.jpg is a 1024x1024 *listing* image: the mark sits on a rounded
white tile in the middle, with the product name set underneath. Scaling the
whole thing to 16px would spend most of the frame on padding and unreadable
type, so each size is cropped from the region that reads best at that size:

  128px  the whole tile, rounded corners and all -- the designed app icon,
         shown on chrome://extensions and in the store listing.
  48/32/16px  tight to the mark, so the pen and bubble still survive the
         downscale in the toolbar, where the tile's corners are 1-2px and
         contribute nothing.

Run after changing the artwork:  python brand/make_icons.py
"""

from pathlib import Path
import sys

try:
    from PIL import Image
except ImportError:
    sys.exit("Pillow is required:  .venv\\Scripts\\python.exe -m pip install pillow")

HERE = Path(__file__).resolve().parent
SOURCE = HERE / "icon.jpg"
OUT = HERE.parent / "extension" / "icons"

# Measured from the artwork: the coloured mark spans (332,246)-(710,630).
CENTRE = (521, 438)
TILE = 500    # includes the white tile's rounded corners
MARK = 400    # tight to the mark itself

PLAN = {128: TILE, 48: MARK, 32: MARK, 16: MARK}


def crop(image: Image.Image, side: int) -> Image.Image:
    cx, cy = CENTRE
    half = side // 2
    return image.crop((cx - half, cy - half, cx + half, cy + half))


def main() -> int:
    if not SOURCE.exists():
        sys.exit(f"missing artwork: {SOURCE}")
    image = Image.open(SOURCE).convert("RGB")
    if image.size != (1024, 1024):
        print(f"  ! artwork is {image.size}, the crop boxes assume 1024x1024")
    OUT.mkdir(parents=True, exist_ok=True)
    for size, side in sorted(PLAN.items(), reverse=True):
        path = OUT / f"icon{size}.png"
        crop(image, side).resize((size, size), Image.LANCZOS).save(path, optimize=True)
        print(f"  {path.name:<14} {size:>3}px  from a {side}px crop")
    print(f"\n  wrote {len(PLAN)} icons to {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
