#!/bin/bash
# The film for the person, from the takes of film.mjs.
#   compose.sh <takes> <out.mp4>   with the instants of the clicks in <takes>/cuts:
#   name start seconds   (one line per take; quicklook is the closing of its panel)
set -euo pipefail
cd "$1"
out="$2"
python3 - <<'E'
from PIL import Image, ImageDraw, ImageFont
def label(name, text, w=1600):
    im = Image.new('RGBA', (w, 60), (24, 24, 27, 255))
    f = ImageFont.truetype('/System/Library/Fonts/SFNS.ttf', 26)
    ImageDraw.Draw(im).text((28, 14), text, font=f, fill=(244, 244, 245, 255))
    im.save(f'label-{name}.png')
label('one-light', 'Una scheda sola: la finestra torna al suo posto')
label('three-light', 'Tre schede: torna quella davanti, la finestra resta')
label('one-dark', 'Una scheda, tema scuro')
label('three-dark', 'Tre schede, tema scuro')
label('reduced-light', 'Movimento ridotto dal sistema: nessun volo')
label('slow', 'Rallentato quattro volte: Topics', 800)
label('quick', 'macOS, Visualizzazione rapida che torna nell’icona', 800)
E
enc=(-an -c:v libx264 -preset fast -crf 16 -pix_fmt yuv420p -r 60)
: > list.txt
while read -r name start seconds; do
  [ "$name" = quicklook ] && continue
  nice ffmpeg -nostdin -y -loglevel error -ss "$start" -t "$seconds" -i "$name.mov" -i "label-$name.png" -filter_complex \
    "[0:v]fps=60,scale=1600:900:flags=lanczos,setsar=1[v];[1:v][v]vstack" "${enc[@]}" "part-$name.mp4"
  echo "file 'part-$name.mp4'" >> list.txt
done < cuts
read -r _ s _ < <(grep '^one-light' cuts)
read -r _ q qs < <(grep '^quicklook' cuts)
slow="${SLOW_SECONDS:-1.25}"
from="$(echo "$s + ${SLOW_FROM:-0.35}" | bc)"
half="setpts=4*(PTS-STARTPTS),fps=60,scale=800:450:flags=lanczos,setsar=1,tpad=stop_mode=clone:stop_duration=6"
nice ffmpeg -nostdin -y -loglevel error -ss "$from" -t "$slow" -i one-light.mov -ss "$q" -t "$qs" -i quicklook.mov -i label-slow.png -i label-quick.png -filter_complex \
  "[0:v]${half}[a];[1:v]${half}[b];[2:v][a]vstack[l];[3:v][b]vstack[r];[l][r]hstack,pad=1600:960:0:225:color=0x18181b[o]" -map "[o]" \
  -t "$(echo "$slow * 4" | bc)" "${enc[@]}" part-slow.mp4
echo "file 'part-slow.mp4'" >> list.txt
nice ffmpeg -nostdin -y -loglevel error -f concat -i list.txt -c copy -movflags +faststart "$out"
ffprobe -v error -show_entries format=duration -of csv=p=0 "$out"
