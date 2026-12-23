// Sample training script placed in the customer's private storage the first time a notebook starts.
// It is the proof of the notebook journey: it uses the GPU when there is one, writes checkpoints atomically to the
// persistent folder, and on the next run resumes from the newest checkpoint that actually loads. When there is none
// it says so and starts fresh; it never reports a resume it did not do.
export const SAMPLE_FILE = 'badgr_checkpoint_demo.py';

export const SAMPLE_SCRIPT = `"""Badgr notebook sample: train a small PyTorch model and keep checkpoints in /workspace.

Run in a notebook cell:   !python badgr_checkpoint_demo.py --steps 2000
A notebook start already runs this in the background and logs to /workspace/train.log:   !tail -n 5 train.log
"""
import argparse
import glob
import os
import re

import torch
from torch import nn

CKPT_DIR = os.environ.get("BADGR_CKPT_DIR", "/workspace/checkpoints")


def save_checkpoint(directory, step, model, optimizer):
    os.makedirs(directory, exist_ok=True)
    final = os.path.join(directory, "ckpt_%08d.pt" % step)
    tmp = final + ".tmp"
    torch.save({"step": step, "model": model.state_dict(), "optimizer": optimizer.state_dict()}, tmp)
    os.replace(tmp, final)  # a checkpoint either exists whole or not at all
    return final


def load_latest(directory, model, optimizer, device):
    """Step restored from the newest checkpoint that loads, or None when there is none."""
    def step_of(path):
        m = re.search(r"ckpt_(\\d+)\\.pt$", path)
        return int(m.group(1)) if m else -1
    for path in sorted(glob.glob(os.path.join(directory, "ckpt_*.pt")), key=step_of, reverse=True):
        try:
            state = torch.load(path, map_location=device)
            model.load_state_dict(state["model"])
            optimizer.load_state_dict(state["optimizer"])
            return int(state["step"])
        except Exception as exc:  # unreadable or partial file: try the one before it
            print("skipping unreadable checkpoint %s (%s)" % (path, exc), flush=True)
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--steps", type=int, default=1000, help="train until this step")
    parser.add_argument("--every", type=int, default=100, help="checkpoint every N steps")
    parser.add_argument("--dir", default=CKPT_DIR)
    args = parser.parse_args()

    device = "cuda" if torch.cuda.is_available() else "cpu"
    print("cuda available: %s" % torch.cuda.is_available(), flush=True)
    if device == "cuda":
        print("gpu: %s" % torch.cuda.get_device_name(0), flush=True)

    torch.manual_seed(0)
    model = nn.Sequential(nn.Linear(16, 64), nn.ReLU(), nn.Linear(64, 1)).to(device)
    optimizer = torch.optim.SGD(model.parameters(), lr=0.01)
    start = load_latest(args.dir, model, optimizer, device)
    if start is None:
        print("no checkpoint found in %s, starting from step 0" % args.dir, flush=True)
        start = 0
    else:
        print("resumed from checkpoint at step %d" % start, flush=True)

    gen = torch.Generator().manual_seed(1)
    weights = torch.randn(16, 1, generator=gen)
    for step in range(start + 1, args.steps + 1):
        x = torch.randn(64, 16, generator=gen)
        y = x @ weights
        loss = nn.functional.mse_loss(model(x.to(device)), y.to(device))
        optimizer.zero_grad()
        loss.backward()
        optimizer.step()
        if step % args.every == 0 or step == args.steps:
            path = save_checkpoint(args.dir, step, model, optimizer)
            print("step %d loss %.5f saved %s" % (step, loss.item(), path), flush=True)


if __name__ == "__main__":
    main()
`;
