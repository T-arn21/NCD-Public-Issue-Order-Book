#!/bin/sh
set -eu

project_dir="$(dirname "$(realpath "$0")")/.."
cd "$project_dir"
docker compose -f compose.yaml -f compose.oci.yaml exec -T proxy nginx -t
docker compose -f compose.yaml -f compose.oci.yaml exec -T proxy nginx -s reload
