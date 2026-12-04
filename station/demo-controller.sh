#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Usage  sh %s /path/to/conveyor-controller\n' "$0" >&2
    exit 2
fi

case "$1" in
    */*) controller=$1 ;;
    *) controller=./$1 ;;
esac
if [ ! -f "$controller" ] || [ ! -x "$controller" ]; then
    printf 'Controller executable unavailable  %s\n' "$controller" >&2
    exit 2
fi

system=$(uname -sr)
case "$system" in
    QNX\ *) runtime=qnx ;;
    Darwin\ *) runtime=macos ;;
    *) runtime=posix ;;
esac

printf '%s\n\n' "$system"
transcript=$(
    {
        printf '%s\n' '1 scan 101 timer 500' '2 classify 101 2' '3 scan 102 timer 500'
        sleep 1
        printf '%s\n' '4 classify 102 2'
        printf '%s\n' '5 scan 103 sensor 5000' '6 classify 103 1' '7 gate 103' '8 gate 103'
    } | "$controller"
)
printf '%s\n\n' "$transcript"

expect() {
    case "$transcript" in
        *"$1"*) ;;
        *)
            printf 'FAIL  %s\n' "$2" >&2
            exit 1
            ;;
    esac
}

expect "{\"type\":\"ready\",\"runtime\":\"$runtime\"}" 'Controller runtime does not match the operating system.'
expect '{"type":"decision","id":101,"route":"b","reason":"matched",' 'The on-time prediction did not select Sort B.'
case "$transcript" in
    *'{"type":"decision","id":102,"route":"manual","reason":"no_result",'*'{"type":"ack","ticket":4,"outcome":"late"}'*) ;;
    *)
        printf '%s\n' 'FAIL  The late prediction did not leave the manual decision in place.' >&2
        exit 1
        ;;
esac
expect '{"type":"decision","id":103,"route":"a","reason":"matched",' 'The sensor signal did not select Sort A.'
expect '{"type":"ack","ticket":8,"outcome":"missing"}' 'The duplicate sensor signal was not rejected.'
if [ "$(printf '%s\n' "$transcript" | grep -Fc '{"type":"decision",')" -ne 3 ]; then
    printf '%s\n' 'FAIL  Expected exactly one decision for each of the three parcels.' >&2
    exit 1
fi

printf '%s\n' \
    'PASS  101 sorted to B on time.' \
    'PASS  102 stayed in manual review after a late prediction.' \
    'PASS  103 sorted to A once despite a duplicate gate signal.'
