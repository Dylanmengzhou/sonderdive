"""Fetch the three pinned OpenBMB weights used for text replies on Apple Silicon."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import hashlib, subprocess, time
base = Path(__file__).resolve().parent / ".local" / "model"
repo = "https://huggingface.co/openbmb/MiniCPM-o-4_5-gguf/resolve/47eeee5b877167846601d816a192f9a2ee62fc25/"
files = [
    ("MiniCPM-o-4_5-Q4_K_M.gguf",5026714400,"1237a97ee081b8abebc47aa7dad565701e8f5f904cdc92f6723ac4281bbc0932"),
    ("vision/MiniCPM-o-4_5-vision-F16.gguf",1095113184,"1453678cc4e4fe18de241952962e234f265cb8dda780773526103ab8ba82f421"),
    ("audio/MiniCPM-o-4_5-audio-F16.gguf",660167904,"d5b188ac7feaf98e17175c3f9bd14bf269301bfd187439fdaa3e3a494fc32ef7"),
]
def fetch(spec):
    name,size,digest=spec
    path=base/name
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path if path.exists() else path.with_suffix(".part")
    if not tmp.exists() or tmp.stat().st_size<size:
        subprocess.run(["curl","--fail","--location","--retry","4","--connect-timeout","15","--speed-limit","16384","--speed-time","40","--silent","--show-error","--continue-at","-","--output",str(tmp),repo+name+"?download=true"],check=True)
    with tmp.open('rb') as f:
        if tmp.stat().st_size!=size or hashlib.file_digest(f,'sha256').hexdigest()!=digest:
            raise ValueError("Model integrity check failed for "+name)
    if tmp!=path: tmp.rename(path)
    print("Verified",name,flush=True)
if __name__=="__main__":
    with ThreadPoolExecutor(max_workers=3) as workers: list(workers.map(fetch,files))
