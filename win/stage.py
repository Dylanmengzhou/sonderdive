"""Assemble only the pinned x64 runtimes. No user directories or model files."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
from zipfile import ZipFile

work,stage=map(Path,sys.argv[1:])
runtime=stage/'runtime'
runtime.mkdir(parents=True)
build=Path('src-tauri/target/x86_64-pc-windows-gnu/release')
manifest=json.loads(Path('win/runtime.json').read_text())
wheels=work/'wheels'
wheels.mkdir(exist_ok=True)


def fetch(dest,url,digest):
    if not dest.exists():
        tmp=dest.with_suffix('.download')
        subprocess.run(['curl','-fsSL','--retry','3','--proto','=https','--proto-redir','=https',url,'-o',tmp],check=True)
        if hashlib.sha256(tmp.read_bytes()).hexdigest()!=digest:
            raise ValueError(f'Unexpected checksum for {dest.name}')
        tmp.replace(dest)
    if hashlib.sha256(dest.read_bytes()).hexdigest()!=digest:
        raise ValueError(f'Unexpected checksum for {dest.name}')


for name,digest in manifest.items():
    if name=='python.zip':
        path=work/name
        fetch(path,'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',digest)
    else:
        path=wheels/name
        if not path.exists():
            project,version=name.split('-')[:2]
            output=subprocess.check_output(['curl','-fsSL','--retry','3',f'https://pypi.org/pypi/{project}/{version}/json'])
            asset=next(a for a in json.loads(output)['urls'] if a['filename']==name)
            if not asset['url'].startswith('https://files.pythonhosted.org/'):
                raise ValueError('Invalid wheel host')
            fetch(path,asset['url'],digest)
    if hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
        raise ValueError(name)
    with ZipFile(path) as z:
        for member in z.namelist():
            if '.data/' in member or member.endswith(('.lib','.h','.hpp','.pyi','.pyc')) or '/tests/' in member:
                continue
            z.extract(member,runtime)

fetch(work/'webview.exe','https://go.microsoft.com/fwlink/p/?LinkId=2124703',
      'aa0d34bc63ae42c4f6164c2ee6ecfdf573004a2d073234ef23394a8d8ada2577')
for name in ['native','desktop','settings','media']:
    shutil.copyfile('win/'+name+'.py',runtime/(name+'.py'))
subprocess.run(['x86_64-w64-mingw32-gcc', '-O2', '-Wall', '-Wextra', '-Werror',
                '-shared', '-static', '-s', 'win/interrupt.c', '-o', runtime/'terra-input.dll',
                '-luser32'], check=True)
shutil.copyfile('voice/asr.py',runtime/'asr.py')
shutil.copyfile(build/'terra-desktop.exe',stage/'Terra.exe')
subprocess.run(['x86_64-w64-mingw32-strip',stage/'Terra.exe'],check=True)
shutil.copyfile(build/'WebView2Loader.dll',stage/'WebView2Loader.dll')
shutil.copyfile(work/'omni/obj/bin/terra-omni.exe',stage/'terra-omni-avx2.exe')
shutil.copyfile(work/'omni/baseline/bin/terra-omni.exe',stage/'terra-omni.exe')
engine=work/'omni/engine'
shutil.copytree(engine/'licenses',stage/'licenses')
shutil.copyfile(engine/'LICENSE',stage/'licenses/LICENSE-llama.cpp')
shutil.copyfile('win/NOTICE.txt',stage/'NOTICE.txt')
assert not any(f.suffix.lower() in {'.gguf','.onnx','.part','.env','.jsonl','.dpapi'} or f.is_symlink() for f in stage.rglob('*'))
