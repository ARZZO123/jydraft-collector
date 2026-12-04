@echo off
chcp 65001 >nul
setlocal

echo [1/2] 安装依赖 frida 与 pyinstaller ...
python -m pip install --upgrade frida pyinstaller || goto :fail

echo [2/2] 打包单文件 exe ...
python -m PyInstaller --onefile --noconfirm --clean ^
  --name JYDraftCollector --collect-all frida collector.py || goto :fail

echo.
echo 完成：dist\JYDraftCollector.exe
echo 直接双击即可运行，目标机无需安装 Python。
pause
exit /b 0

:fail
echo.
echo 打包失败，请检查上方报错。
pause
exit /b 1
