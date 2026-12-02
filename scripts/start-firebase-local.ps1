$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    $dockerBin = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin'
    if (Test-Path (Join-Path $dockerBin 'docker.exe')) { $env:Path = "$dockerBin;$env:Path" }
}
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw 'Docker CLI is unavailable. Start Docker Desktop and reopen the terminal.'
}
node --env-file=.env.foundation -e "const e=process.env; if(e.APP_MODE!=='foundation'||e.NODE_ENV!=='development'||e.HOST!=='127.0.0.1'||e.PORT!=='3002'||e.AUTH_ORIGIN!=='http://127.0.0.1:5175'||[e.DATABASE_URL,e.DIRECT_URL].filter(Boolean).some(v=>new URL(v).host!=='127.0.0.1:55433')||!e.DATABASE_URL||e.REDIS_URL!=='redis://127.0.0.1:56379') process.exit(1)"
if ($LASTEXITCODE) { throw 'Expected local foundation settings in .env.foundation.' }

docker compose --env-file .env.foundation -f compose.foundation.yml up -d --wait
if ($LASTEXITCODE) { throw 'Local database services failed to start.' }

npm.cmd run build:api
if ($LASTEXITCODE) { throw 'API build failed.' }
node --env-file=.env.foundation node_modules/prisma/build/index.js migrate deploy
if ($LASTEXITCODE) { throw 'Database migration failed.' }
node --env-file=.env.foundation server/dist/server/provisionAdmin.js
if ($LASTEXITCODE) { throw 'Super Admin provisioning failed. Check Firebase Admin credentials and the configured Google identity.' }

$env:SKS_API_PROXY_TARGET = 'http://127.0.0.1:3002'
$api = Start-Process (Get-Command node).Source -ArgumentList '--env-file=.env.foundation','server/dist/server/index.js' -NoNewWindow -PassThru
try {
    node node_modules/vite/bin/vite.js --mode firebase --host 127.0.0.1 --port 5175 --strictPort
    if ($LASTEXITCODE) { throw 'Vite exited with an error.' }
} finally {
    if (-not $api.HasExited) { Stop-Process -InputObject $api -ErrorAction SilentlyContinue }
}