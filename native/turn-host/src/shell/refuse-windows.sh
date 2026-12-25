#!/bin/sh
# What 'command kill', 'env pkill' and the like reach on Windows: nothing is sent.
echo "topics signal guard: refused, no signal sent: call kill as a shell command, on a job of this shell." >&2
exit 1
