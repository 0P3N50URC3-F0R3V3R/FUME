# Depth pictures from cover art (white = near), for the server's `depth` command. Depth Anything V2 Small, on the CPU.
# stdin: one {"appid", "cover", "out"} per line. stdout: NDJSON. It only reads covers and writes the files named.
import json
import os
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image

WIDTH = 384  # the client samples the picture on a coarser grid than this


def say(**event):
    print(json.dumps(event), flush=True)


def depth(session, cover):
    img = Image.open(cover).convert('RGB')
    scale = 518 / min(img.size)
    size = [max(14, round(side * scale / 14) * 14) for side in img.size]
    x = np.asarray(img.resize(size, Image.BICUBIC), np.float32) / 255
    x = (x - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    d = session.run(None, {session.get_inputs()[0].name: x.transpose(2, 0, 1)[None].astype(np.float32)})[0].squeeze()
    low, high = np.percentile(d, (1, 99))
    d = np.clip((d - low) / (high - low + 1e-9), 0, 1)
    width = min(WIDTH, img.width)
    return Image.fromarray((d * 255).astype(np.uint8)).resize((width, round(width * img.height / img.width)), Image.BICUBIC)


def main():
    jobs = [json.loads(line) for line in sys.stdin.buffer.read().decode('utf-8').splitlines() if line]
    model = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'depth', 'model.onnx')
    session = ort.InferenceSession(model, providers=['CPUExecutionProvider'])
    for i, job in enumerate(jobs, 1):
        say(t='depot', i=i, n=len(jobs), appid=job['appid'])
        try:
            depth(session, job['cover']).save(job['out'])
        except Exception as e:
            say(t='failed', appid=job['appid'], message=str(e))
        else:
            say(t='made', appid=job['appid'])
    say(t='done')


if __name__ == '__main__':
    main()
