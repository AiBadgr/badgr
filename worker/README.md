# Badgr supply worker

The program `badgr connect supply` installs on a supplier's computer. Licensed under Apache-2.0.

Docker Hub images of `michaelmanleyx/aibadgr-worker` pushed before December 2026 were not built from this source.

## What it does

It registers the device with Badgr, sends heartbeats, fetches paid jobs, runs them with a language model and returns the result. If the model cannot load it takes no jobs. Job prompts and results are not written to its log.

- Docker restarts it after a crash or reboot until you stop or remove it.
- On Linux with an NVIDIA GPU it gets access to all GPUs.
- It has network access. It reads `~/.badgr/connect` (read only) and a device token, writes a status folder and keeps a model cache in the `badgr-supplier-models` volume.
- It downloads models from Hugging Face. It loads them with `trust_remote_code=False`, so no code shipped in a model repository is run. The default is chosen by GPU memory: Mistral 7B from 10 GB, otherwise Phi-3.5 Mini; Llama 3.1 8B from 16 GB when `HF_TOKEN` holds a token with access to it. Models are chosen by the worker's own settings, never by a job.

## Inspect, stop and remove

```bash
docker ps --filter "name=badgr-connect_"
docker inspect --format '{{.Config.Image}}' <container>
docker logs <container>
docker stop <container>
docker restart <container>
```

To remove everything (container, image, model cache, supplier token and this device's registration), from `badgr-cli` 1.2.56:

```bash
badgr connect supply --remove
```

## Verify the installed code

Print the program inside the image and compare it with `agent.py` here, at the commit for your release:

```bash
docker run --rm --entrypoint cat <image> /app/agent.py | sha256sum
sha256sum agent.py
```

## Build and test

```bash
docker build -t badgr-supply-worker .
pip install -r requirements.txt pytest
pytest test_agent.py
```

Builds are not bit for bit reproducible: the base image and system packages are not pinned.
