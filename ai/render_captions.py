"""Render caption glyphs to an RGBA stream for the final FFmpeg overlay."""
import functools
import json
import math
import sys
import subprocess
from pathlib import Path

import regex
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageColor, ImageChops, ImageOps

FONT_DIR = Path('/System/Library/Fonts/Supplemental')
REGULAR_ONLY = {'Impact', 'Arial Black'}
FONT_SUFFIXES = {'Arial': ('', ' Bold', ' Italic', ' Bold Italic'),
                 'Trebuchet MS': ('', ' Bold', ' Italic', ' Bold Italic')}

COLLECTION_FACES = {
    'Chalkboard': ('Chalkboard', (0,1,0,1)), 'Futura': ('Futura', (0,2,1,1)),
    'Gill Sans': ('GillSans', (0,1,2,3)), 'American Typewriter': ('AmericanTypewriter', (0,2,0,2)),
    'Rockwell': ('Rockwell', (0,2,1,3)), 'Copperplate': ('Copperplate', (0,2,0,2)),
    'Baskerville': ('Baskerville', (0,1,2,3)), 'Didot': ('Didot', (0,2,1,1)),
    'Bodoni 72': ('Bodoni 72', (0,2,1,1)), 'Papyrus': ('Papyrus', (1,1,1,1)),
}
FONT_FILES = {'Arial Rounded MT Bold': 'Arial Rounded Bold.ttf', 'Brush Script MT': 'Brush Script.ttf'}


@functools.lru_cache(maxsize=300)
def font(style_name, size, bold, italic):
    variant = int(bold) + int(italic) * 2
    if style_name in COLLECTION_FACES:
        filename, faces = COLLECTION_FACES[style_name]
        candidate = FONT_DIR / (filename + '.ttc')
        if candidate.is_file():
            return ImageFont.truetype(str(candidate), size, index=faces[variant])
    if style_name in FONT_FILES:
        candidate = FONT_DIR / FONT_FILES[style_name]
        if candidate.is_file():
            return ImageFont.truetype(str(candidate), size)
    suffix = FONT_SUFFIXES.get(style_name, ('', ' Bold', ' Italic', ' Bold Italic'))[int(bold) + int(italic) * 2]
    if style_name in REGULAR_ONLY:
        suffix = ''
    candidates = [FONT_DIR / (style_name + suffix + '.ttf'), FONT_DIR / (style_name + '.ttf'), FONT_DIR / 'Arial.ttf']
    for candidate in candidates:
        if candidate.is_file():
            return ImageFont.truetype(str(candidate), size)
    return ImageFont.load_default(size=size)


def appearance(style, index, length, elapsed, duration):
    clamp = lambda value: max(0, min(1, value))
    span = min(.3, duration * .4)
    delay = min(duration * .45, index * style['stagger'])
    end_delay = min(duration * .3, max(0, length - index - 1) * style['stagger'])
    enter, leave = clamp((elapsed - delay) / span), clamp((duration - elapsed - end_delay) / span)
    ease = 1 - (1 - enter) ** 3
    opacity, offset, scale = 1, 0, 1
    if style['enter'] == 'type':
        opacity *= elapsed >= (delay if style['stagger'] else min(duration * .45, index * .035))
    if style['enter'] in ('fade', 'rise', 'pop'):
        opacity *= enter
    if style['enter'] == 'rise':
        offset += (1 - ease) * .65
    if style['enter'] == 'pop':
        scale *= .6 + .4 * ease + .16 * math.sin(math.pi * enter)
    if style['exit'] != 'none':
        opacity *= leave
    if style['exit'] == 'sink':
        offset += (1 - leave) * .65
    if style['exit'] == 'shrink':
        scale *= .55 + .45 * leave
    return opacity, offset, scale


def make_glyph(text, style, size):
    look = style['look']
    face = font(style['font'], size, style['bold'], style['italic'] or look == 'retro')
    advance = face.getlength(text)
    left, top, right, bottom = face.getbbox(text, anchor='ls')
    pad = max(4, round(size * .25))
    glyph = Image.new('RGBA', (max(1, right-left+2*pad), max(1, bottom-top+2*pad)))
    anchor = (pad-left, pad-top)
    stroke = max(1, round(size * (.045 if look in ('clean','outline','retro') else .024)))
    if look in ('glow','neon','retro','electric'):
        ImageDraw.Draw(glyph).text(anchor,text,font=face,anchor='ls',fill=style['accent'],stroke_width=stroke*3,stroke_fill=style['accent'])
        glyph = glyph.filter(ImageFilter.GaussianBlur(max(1,size*.09)))
    draw = ImageDraw.Draw(glyph)
    if look in ('comic', 'shadow', 'balloon'):
        depth = max(1,round(size * (.17 if look == 'shadow' else .09)))
        edge = max(1,round(size * (.11 if look == 'balloon' else .075)))
        draw.text((anchor[0]+depth//2,anchor[1]+depth),text,font=face,anchor='ls',
                  fill='#28143c',stroke_width=edge,stroke_fill='#28143c')
    if look == 'balloon' and text.strip():
        edge = max(1,round(size*.11))
        draw.text(anchor,text,font=face,anchor='ls',fill=style['accent'],stroke_width=edge+1,stroke_fill=style['accent'])
        mask = Image.new('L',glyph.size)
        ImageDraw.Draw(mask).text(anchor,text,font=face,anchor='ls',fill=255,stroke_width=edge,stroke_fill=255)
        fill = ImageColor.getrgb(style['color'])
        accent = ImageColor.getrgb(style['accent'])
        gradient = Image.new('RGBA',glyph.size)
        paint = ImageDraw.Draw(gradient)
        for row in range(glyph.height):
            p=max(0,min(1,(row-pad+edge)/max(1,bottom-top+2*edge)))
            tint=.16+.51*p
            white=.40*math.exp(-((p-.23)/.12)**2)
            color=tuple(round((a*(1-tint)+b*tint)*(1-white)+255*white) for a,b in zip(fill,accent))
            paint.line((0,row,glyph.width,row),fill=color)
        gradient.putalpha(mask)
        glyph.alpha_composite(gradient)
        # Keep the counters of letters such as B, A and O legible at thick stroke widths.
        letter = Image.new('L',glyph.size)
        ImageDraw.Draw(letter).text(anchor,text,font=face,anchor='ls',fill=255)
        outside = letter.point(lambda value: 255 if value >= 128 else 0)
        ImageDraw.floodfill(outside,(0,0),255)
        counters = ImageOps.invert(outside)
        glyph.putalpha(ImageChops.subtract(glyph.getchannel('A'),counters))
        return glyph,max(advance*.68,advance-size*.19),left-pad,top-pad
    fill = style['color'] if look != 'retro' else '#ffd15a'
    draw.text(anchor,text,font=face,anchor='ls',fill=fill,stroke_width=stroke,
              stroke_fill=style['accent'] if look=='neon' else '#170e24')
    if look in ('retro','chrome'):
        mask = Image.new('L', glyph.size)
        ImageDraw.Draw(mask).text(anchor,text,font=face,anchor='ls',fill=255)
        gradient = Image.new('RGBA',glyph.size)
        color = ImageDraw.Draw(gradient)
        for y in range(glyph.height):
            p=max(0,min(1,(y-pad)/max(1,bottom-top)))
            if look == 'chrome':
                level = 240 - 210 * abs((p*2)%1-.4) if p < .51 else 85 + 165*p
                color.line((0,y,glyph.width,y),fill=(round(level*.87),round(level*.94),round(level),255))
            else:
                color.line((0,y,glyph.width,y),fill=(255,round(237-157*p),round(121-85*p),255))
        gradient.putalpha(mask)
        glyph.alpha_composite(gradient)
    return glyph, advance, left-pad, top-pad


def layout(cue, defaults, width, height):
    runs = []
    lines = []
    count = 0
    overrides = cue.get('characters', {})
    for index, text in enumerate(regex.findall(r'\X',cue['text'])):
        style = defaults | cue.get('style', {}) | overrides.get(str(index), {})
        size = max(1, round(min(width,height) * style['size'] / 100))
        if text == '\n':
            lines.append(runs)
            runs, count = [], 0
            continue
        glyph, advance, dx, dy = make_glyph(text, style, size)
        if runs and count + advance > width * .89:
            lines.append(runs)
            runs, count = [], 0
        runs.append((index,glyph,advance,dx,dy,size,style))
        count += advance
    if runs:
        lines.append(runs)
    glyphs = []
    sizes = [max([run[5] for run in line], default=round(height*.07))*1.2 for line in lines]
    y = cue['y'] * height - sum(sizes)/2
    for line, line_height in zip(lines,sizes):
        x = cue['x']*width - sum(run[2] for run in line)/2
        for index,glyph,advance,dx,dy,size,style in line:
            glyphs.append((index,glyph,round(x+dx),round(y+line_height*.76+dy),size,(x,y,x+advance,y+line_height),style))
            x += advance
        y += line_height
    return glyphs, len(regex.findall(r'\X',cue['text']))


def draw_electricity(picture, groups):
    if not groups:
        return
    glow = Image.new('RGBA', picture.size)
    core = Image.new('RGBA', picture.size)
    glow_pen, core_pen = ImageDraw.Draw(glow), ImageDraw.Draw(core)
    max_thickness = 1
    for box, time, color, opacity in groups:
        left,top,right,bottom = box
        height,width = bottom-top,right-left
        cx,cy = (left+right)/2,(top+bottom)/2
        points = []
        for index in range(33):
            t = index/32
            angle = time*7 - t*math.pi*1.62
            uneven = math.sin(t*51-time*17)*.10 + math.cos(t*101+time*23)*.045
            points.append((cx+math.cos(angle)*(width*.52+height*(.19+uneven)),
                           cy+math.sin(angle)*height*(.58+uneven)))
        thickness = max(1,round(height*.065))
        max_thickness = max(max_thickness,thickness)
        accent = ImageColor.getrgb(color)
        glow_pen.line(points,fill=accent+(round(235*opacity),),width=thickness*3,joint='curve')
        core_pen.line(points,fill=accent+(round(200*opacity),),width=max(1,thickness),joint='curve')
        core_pen.line(points,fill=(255,255,255,round(220*opacity)),width=max(1,thickness//2))
        x,y = points[0]
        core_pen.ellipse((x-thickness,y-thickness,x+thickness,y+thickness),fill=(255,255,255,round(230*opacity)))
    bounds = glow.getbbox()
    if bounds:
        margin = max_thickness*4
        crop = (max(0,bounds[0]-margin),max(0,bounds[1]-margin),min(picture.width,bounds[2]+margin),min(picture.height,bounds[3]+margin))
        picture.alpha_composite(glow.crop(crop).filter(ImageFilter.GaussianBlur(max_thickness*1.3)),crop[:2])
    picture.alpha_composite(core)


def render(payload, stream):
    width, height, fps = payload['width'], payload['height'], payload['fps']
    cues = sorted(payload['captions'], key=lambda cue: cue['start'])
    cursor = 0
    active = []
    previous_key = None
    pixels = bytes(width*height*4)
    blank = pixels
    for frame_number in range(math.ceil(payload['duration']*fps)):
        time = frame_number / fps
        active = [(cue, glyphs, count) for cue,glyphs,count in active if time < cue['end']]
        while cursor < len(cues) and cues[cursor]['start'] <= time:
            cue = cues[cursor]
            cursor += 1
            if time < cue['end']:
                glyphs, count = layout(cue,payload['defaults'],width,height)
                active.append((cue,glyphs,count))
        key = tuple(cue['id'] for cue,_,_ in active)
        animated = any(style['enter'] != 'none' or style['exit'] != 'none' or style['look']=='electric' for _,glyphs,_ in active for *_,style in glyphs)
        if not active:
            pixels = blank
        elif key != previous_key or animated:
            picture = Image.new('RGBA',(width,height))
            electric_groups = []
            for cue,glyphs,count in active:
                current = None
                for index,glyph,x,y,size,box,style in glyphs:
                    opacity, offset, scale = appearance(style,index,count,time-cue['start'],cue['end']-cue['start'])
                    if style['look'] == 'electric' and opacity >= .15:
                        left,top,right,bottom = box
                        top += offset*size
                        bottom += offset*size
                        if current and (current[2] != style['accent'] or abs(current[0][1]-top) > size*.55):
                            electric_groups.append(current)
                            current = None
                        if current:
                            bounds, elapsed, color, strength = current
                            current = ((bounds[0],min(bounds[1],top),right,max(bounds[3],bottom)),elapsed,color,max(strength,opacity))
                        else:
                            current = ((left,top,right,bottom),time-cue['start'],style['accent'],opacity)
                    elif current:
                        electric_groups.append(current)
                        current = None
                    if opacity <= 0:
                        continue
                    image = glyph
                    if abs(scale-1) > .001:
                        image = glyph.resize((max(1,round(glyph.width*scale)),max(1,round(glyph.height*scale))),Image.Resampling.BICUBIC)
                    if opacity < .999:
                        image = image.copy()
                        image.putalpha(image.getchannel('A').point(lambda a: round(a*opacity)))
                    picture.alpha_composite(image,(x+(glyph.width-image.width)//2,y+round(offset*size)+(glyph.height-image.height)//2))
                if current:
                    electric_groups.append(current)
            draw_electricity(picture,electric_groups)
            pixels = picture.tobytes()
        previous_key = key
        stream.write(pixels)


if __name__ == '__main__':
    with open(sys.argv[1], encoding='utf8') as config:
        payload = json.load(config)
    command = ['ffmpeg','-v','error','-y','-f','rawvideo','-pixel_format','rgba',
               '-video_size',f"{payload['width']}x{payload['height']}",'-framerate',str(payload['fps']),
               '-i','pipe:0','-an','-c:v','qtrle','-pix_fmt','argb',sys.argv[2]]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as encoder:
        try:
            render(payload, encoder.stdin)
        finally:
            encoder.stdin.close()
        if encoder.wait():
            raise RuntimeError('Could not encode the caption overlay.')
