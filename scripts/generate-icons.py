#!/usr/bin/env python3
"""Generate ARJO Clip icons: glossy black rounded square, vivid red clipboard,
gold clip and lines. No white anywhere (verified after rendering)."""
from PIL import Image, ImageDraw
import os

OUT = os.path.join(os.path.dirname(__file__), '..', 'assets')
S = 1024  # supersample, downscale for smooth edges

def rounded(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)

def render():
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # Glossy black body (dark warm black, never white)
    rounded(d, [24, 24, S - 24, S - 24], 210, (18, 13, 10, 255))
    # Gold rim
    d.rounded_rectangle([24, 24, S - 24, S - 24], radius=210, outline=(212, 160, 32, 255), width=14)
    # Gloss highlight: translucent gold, not white
    gloss = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(gloss)
    gd.ellipse([-260, -420, 760, 340], fill=(255, 190, 60, 46))
    mask = Image.new('L', (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([24, 24, S - 24, S - 24], radius=210, fill=255)
    gloss.putalpha(Image.composite(gloss.getchannel('A'), Image.new('L', (S, S), 0), mask))
    img.alpha_composite(gloss)
    d = ImageDraw.Draw(img)
    # Red clipboard board
    rounded(d, [272, 208, 752, 856], 56, (196, 18, 28, 255))
    d.rounded_rectangle([272, 208, 752, 856], radius=56, outline=(120, 8, 16, 255), width=10)
    # Dark paper inset (warm charcoal, not white)
    rounded(d, [332, 316, 692, 796], 34, (38, 30, 24, 255))
    # Gold clip at top
    rounded(d, [412, 140, 612, 300], 44, (232, 176, 40, 255))
    d.rounded_rectangle([412, 140, 612, 300], radius=44, outline=(146, 102, 10, 255), width=10)
    d.ellipse([478, 176, 546, 244], fill=(90, 60, 6, 255))
    # Gold text lines on paper, last one shorter; red pin dot
    y = 392
    for i, w in enumerate([292, 292, 292, 180]):
        rounded(d, [380, y, 380 + w, y + 40], 20, (240, 190, 64, 255) if i % 2 == 0 else (214, 150, 34, 255))
        y += 92
    d.ellipse([612, 700, 664, 752], fill=(232, 30, 42, 255))
    d.ellipse([628, 716, 648, 736], fill=(140, 10, 18, 255))
    return img

def main():
    os.makedirs(OUT, exist_ok=True)
    base = render()
    for size in (512, 256, 128, 64, 48):
        icon = base.resize((size, size), Image.LANCZOS)
        # No-white law: fail loudly if any near-white opaque pixel sneaks in.
        px = icon.convert('RGBA').getdata()
        bad = sum(1 for r, g, b, a in px if a > 200 and r > 240 and g > 240 and b > 240)
        assert bad == 0, f'icon-{size} has {bad} near-white pixels'
        icon.save(os.path.join(OUT, f'icon-{size}.png'))
        print(f'icon-{size}.png ok, near-white pixels: 0')

if __name__ == '__main__':
    main()
