#!/bin/sh
# Samples workerd, wrangler, bun and node beside a corpus lane: one ps row per process each second,
# and one free -m Mem line every 5 seconds. Stop it with a signal; it exits 0 on INT or TERM.
# usage: sh scripts/e2e/corpus/sensors-sampler.sh <out-dir>
set -u

out=${1:?usage: sensors-sampler.sh <out-dir>}
mkdir -p "$out" || exit 1
csv="$out/ps.csv"
mem="$out/free.log"
[ -s "$csv" ] || echo "ts,pid,kind,lstart,rss_kb,nlwp" > "$csv"
trap 'exit 0' INT TERM

i=0
while :; do
	ts=$(date +%s)
	ps -eo pid=,rss=,nlwp=,lstart=,args= 2> /dev/null | awk -v ts="$ts" '
		{
			name = $9
			n = split(name, p, "/")
			name = p[n]
			kind = ""
			if (name == "workerd" || name == "bun" || name == "node") kind = name
			if ($0 ~ /wrangler/) kind = "wrangler"
			if (kind == "" || $0 ~ /sensors-sampler/) next
			print ts "," $1 "," kind "," $4 " " $5 " " $6 " " $7 " " $8 "," $2 "," $3
		}' >> "$csv"
	if [ $((i % 5)) -eq 0 ]; then
		printf '%s %s\n' "$ts" "$(free -m | awk '/^Mem:/')" >> "$mem"
	fi
	i=$((i + 1))
	sleep 1
done
