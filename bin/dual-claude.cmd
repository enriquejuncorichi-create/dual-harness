@echo off
setlocal
for %%I in (bun.exe) do set "runtime=%%~$PATH:I"
if defined runtime goto bun
for %%I in (node.exe) do set "runtime=%%~$PATH:I"
if not defined runtime (
  echo Dual Harness requires Bun or Node.js 24.14+ on PATH. 1>&2
  exit /b 1
)
"%runtime%" "%~dp0..\launch.mts" claude %*
exit /b %errorlevel%
:bun
"%runtime%" --no-env-file --no-install --config="%~dp0..\bunfig.toml" "%~dp0..\launch.mts" claude %*
exit /b %errorlevel%
