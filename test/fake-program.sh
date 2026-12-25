#!/bin/sh
# Every pretend program of the tests, linked to under the name of what it pretends to be. One file for all of them: a Mac looks at each
# new program for a third of a second before it runs it the first time. fake-program.js makes the links and says what to run.
dir=${0%/*}
{ read -r node; read -r main; } < "$dir/.program"
FAKE_PROGRAM_DIR=$dir exec "$node" "$main" "${0##*/}" "$@"
