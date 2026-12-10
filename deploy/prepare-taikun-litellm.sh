#!/bin/bash
set -euo pipefail
umask 077
config_dir=/etc/taikun-books-gateway
source_dir=$(cd "$(dirname "$0")" && pwd)
dockerfile="$source_dir/customer/LiteLLM.Dockerfile"
image=$(awk 'NR == 1 && $1 == "FROM" {print $2}' "$dockerfile")
[[ $image =~ ^ghcr\.io/berriai/litellm:v[0-9.]+@sha256:[a-f0-9]{64}$ ]]
command -v docker >/dev/null
install -d -m 0700 "$config_dir"
exec 9>"$config_dir/prepare.lock"
flock -n 9
if [[ ! -s "$config_dir/proxy.env" ]]; then
  pid=$(systemctl show -p MainPID --value taikun-books.service)
  python3 - "$pid" "$config_dir" <<'PY'
import os, pathlib, secrets, sys, urllib.parse

pid, target = sys.argv[1:]
env = dict(part.split(b'=', 1) for part in pathlib.Path(f'/proc/{pid}/environ').read_bytes().split(b'\0') if b'=' in part)
api_key = env.get(b'BOOKS_LLM_API_KEY', b'').decode()
base = urllib.parse.urlsplit(env.get(b'BOOKS_LLM_BASE_URL', b'').decode())
if base.hostname != 'api.openai.com' or not api_key or any(c.isspace() for c in api_key):
    raise SystemExit('The live Books service needs a direct OpenAI key for the initial gateway setup.')
gateway_key = 'sk-' + secrets.token_hex(32)
directory = pathlib.Path(target)
def write(name, content):
    fd = os.open(directory / (name + '.next'), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(content)
    (directory / (name + '.next')).replace(directory / name)
write('client.env', f'BOOKS_LLM_API_KEY={gateway_key}\nBOOKS_LLM_BASE_URL=http://127.0.0.1:4000/v1\nBOOKS_LLM_MODEL=books-receipt\nBOOKS_LLM_GATEWAY=litellm\n')
write('proxy.env', f'OPENAI_API_KEY={api_key}\nLITELLM_MASTER_KEY={gateway_key}\nLITELLM_LOG=CRITICAL\n')
PY
fi
if docker container inspect taikun-books-litellm >/dev/null 2>&1; then
  echo 'The Taikun Books gateway container already exists. Verify it before changing the Books route.'
  exit 0
fi
install -m 0644 "$source_dir/customer/litellm.yaml" "$config_dir/litellm.yaml"
docker pull "$image"
docker run --detach --name taikun-books-litellm --restart unless-stopped \
  --network host --cap-drop ALL --security-opt no-new-privileges \
  --memory 420m --memory-swap 650m --log-opt max-size=5m --log-opt max-file=2 \
  --env-file "$config_dir/proxy.env" \
  --mount "type=bind,source=$config_dir/litellm.yaml,target=/etc/books/litellm.yaml,readonly" \
  "$image" --config /etc/books/litellm.yaml --host 127.0.0.1 --port 4000
for _ in $(seq 1 45); do
  if curl --fail --silent --max-time 2 http://127.0.0.1:4000/health/readiness >/dev/null; then
    echo 'LiteLLM is ready on loopback. Books still uses its existing route.'
    exit 0
  fi
  sleep 1
done
echo 'LiteLLM did not become ready. Books still uses its existing route.' >&2
exit 1
