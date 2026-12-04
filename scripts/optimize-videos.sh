#!/usr/bin/env bash
# Builds the homepage collection videos from a master MP4 (the original camera or editor export):
#   name.webm        VP9, the source browsers pick first
#   name.mp4         smaller H.264 fallback for browsers without WebM
#   name-poster.webp first frame, shown until the video is in view
# The videos play muted, so the audio track is dropped. Run it on the master, not on a file this
# script already wrote, or each run loses a little more quality.
# Usage: scripts/optimize-videos.sh path/to/balms.mp4 [more.mp4 ...]
set -euo pipefail

out_dir=${OUT_DIR:-public/videos}

vp9() {
  local crf=$1 master=$2 log=$3 out=$4
  ffmpeg -hide_banner -loglevel error -y -i "$master" -an -sn -dn -map_metadata -1 \
    -c:v libvpx-vp9 -b:v 0 -crf "$crf" -row-mt 1 -deadline good -cpu-used 2 -pix_fmt yuv420p \
    -pass 1 -passlogfile "$log" -f null /dev/null
  ffmpeg -hide_banner -loglevel error -y -i "$master" -an -sn -dn -map_metadata -1 \
    -c:v libvpx-vp9 -b:v 0 -crf "$crf" -row-mt 1 -deadline good -cpu-used 2 -pix_fmt yuv420p \
    -pass 2 -passlogfile "$log" "$out"
}

for src in "$@"; do
  name=$(basename "${src%.*}")
  work=$(mktemp -d)
  cp "$src" "$work/master.mp4"

  ffmpeg -hide_banner -loglevel error -y -i "$work/master.mp4" -an -sn -dn -map_metadata -1 \
    -c:v libx264 -preset slow -crf 30 -profile:v high -pix_fmt yuv420p -movflags +faststart \
    "$work/small.mp4"
  if [ "$(stat -c%s "$work/small.mp4")" -ge "$(stat -c%s "$work/master.mp4")" ]; then
    cp "$work/master.mp4" "$work/small.mp4"
  fi
  mp4_size=$(stat -c%s "$work/small.mp4")

  # Raise CRF until the WebM is smaller than the MP4 fallback, or the picture would get too soft.
  crf=44
  vp9 "$crf" "$work/master.mp4" "$work/vp9" "$work/out.webm"
  while [ "$(stat -c%s "$work/out.webm")" -ge "$mp4_size" ] && [ "$crf" -lt 52 ]; do
    crf=$((crf + 4))
    vp9 "$crf" "$work/master.mp4" "$work/vp9" "$work/out.webm"
  done

  mv "$work/out.webm" "$out_dir/$name.webm"
  mv "$work/small.mp4" "$out_dir/$name.mp4"
  ffmpeg -hide_banner -loglevel error -y -i "$work/master.mp4" -frames:v 1 -c:v libwebp -quality 70 \
    "$out_dir/$name-poster.webp"

  rm -rf "$work"
  echo "$name: webm crf $crf"
  ls -l "$out_dir/$name.webm" "$out_dir/$name.mp4" "$out_dir/$name-poster.webp"
done
