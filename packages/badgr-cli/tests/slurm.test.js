import { describe, it, expect } from 'vitest';
import { parseSlurmScript, envForArrayTask, SlurmParseError } from '../src/slurm.js';

const BASIC = `#!/bin/bash
#SBATCH --job-name=train
#SBATCH --cpus-per-task=32
#SBATCH --mem=128G
#SBATCH --gres=gpu:a100:2
#SBATCH --time=02:30:00
#SBATCH --export=FOO=bar,BAZ=qux

python train.py --epochs 10
`;

const ARRAY = `#!/bin/bash
#SBATCH --job-name=screen
#SBATCH --array=1-100:5
#SBATCH --gpus=1
#SBATCH --partition=gpu-fast
#SBATCH --mail-user=someone@example.com

python screen.py --scenario $SLURM_ARRAY_TASK_ID
`;

describe('parseSlurmScript', () => {
  it('parses cpus, mem, gres, time, export', () => {
    const job = parseSlurmScript(BASIC, { filename: 'train.slurm' });
    expect(job.name).toBe('train');
    expect(job.cpus).toBe(32);
    expect(job.memGb).toBeCloseTo(128);
    expect(job.gpuCount).toBe(2);
    expect(job.gpuType).toBe('a100');
    expect(job.timeMinutes).toBe(150);
    expect(job.env).toEqual({ FOO: 'bar', BAZ: 'qux' });
    expect(job.command).toContain('python train.py --epochs 10');
    expect(job.arrayIndices).toEqual([]);
  });

  it('parses --array ranges with a step and ignores unknown directives', () => {
    const job = parseSlurmScript(ARRAY, { filename: 'screen.slurm' });
    expect(job.arrayIndices).toEqual([1, 6, 11, 16, 21, 26, 31, 36, 41, 46, 51, 56, 61, 66, 71, 76, 81, 86, 91, 96]);
    expect(job.gpuCount).toBe(1);
    expect(job.ignoredDirectives).toContain('--partition=gpu-fast');
    expect(job.ignoredDirectives).toContain('--mail-user=someone@example.com');
  });

  it('parses mem-per-cpu combined with cpus-per-task', () => {
    const job = parseSlurmScript(`#SBATCH --cpus-per-task=4\n#SBATCH --mem-per-cpu=2G\necho hi\n`);
    expect(job.memGb).toBeCloseTo(8);
  });

  it('parses simple comma/range --array lists', () => {
    const job = parseSlurmScript(`#SBATCH --array=1,3,5-7\necho hi\n`);
    expect(job.arrayIndices).toEqual([1, 3, 5, 6, 7]);
  });

  it('throws when there is no runnable command', () => {
    expect(() => parseSlurmScript(`#!/bin/bash\n#SBATCH --job-name=empty\n`)).toThrow(SlurmParseError);
  });

  it('supports export lines in the script body in addition to --export', () => {
    const job = parseSlurmScript(`#SBATCH --job-name=x\nexport MODE="fast"\npython run.py\n`);
    expect(job.env.MODE).toBe('fast');
  });
});

describe('envForArrayTask', () => {
  it('injects SLURM_ARRAY_TASK_ID/JOB_ID on top of the base env', () => {
    const env = envForArrayTask({ FOO: 'bar' }, 7, 'rcpt-123');
    expect(env).toEqual({ FOO: 'bar', SLURM_ARRAY_TASK_ID: '7', SLURM_ARRAY_JOB_ID: 'rcpt-123' });
  });

  it('leaves env untouched for non-array jobs', () => {
    const env = envForArrayTask({ FOO: 'bar' }, null, null);
    expect(env).toEqual({ FOO: 'bar' });
  });
});
