"""Phase 2, step 5b-1: PROBE. Scores nothing.

Loads a checkpoint the same way mjlab's play.py does, runs the policy for a few
seconds with 4 robots, and prints what we need to know to write the real scorer:
  - how step() returns its results (and how a fall shows up)
  - how to set the speed command
  - how to read the robot's height and push it

Run on Kaggle, from the riglab folder:
  uv run python tests/probe_env.py <path-to-checkpoint.pt>
"""

import sys
from dataclasses import asdict
from pathlib import Path

import torch

import mjlab.tasks  # noqa: F401  (fills the task list; also finds riglab through the entry point)
from mjlab.envs import ManagerBasedRlEnv
from mjlab.rl import MjlabOnPolicyRunner, RslRlVecEnvWrapper
from mjlab.tasks.registry import list_tasks, load_env_cfg, load_rl_cfg, load_runner_cls
from mjlab.utils.torch import configure_torch_backends

TASK_ID = "Riglab-Velocity-Flat"
NUM_ENVS = 4


def short(obj, n=12):
    """Names of an object's attributes, without the boring __x__ ones."""
    return [a for a in dir(obj) if not a.startswith("_")][:60]


def main():
    ckpt = Path(sys.argv[1])
    assert ckpt.exists(), f"checkpoint not found: {ckpt}"
    configure_torch_backends()
    device = "cuda:0" if torch.cuda.is_available() else "cpu"

    print("task registered:", TASK_ID in list_tasks())

    # Same steps as play.py -------------------------------------------------
    env_cfg = load_env_cfg(TASK_ID, play=True)
    agent_cfg = load_rl_cfg(TASK_ID)
    env_cfg.scene.num_envs = NUM_ENVS
    env = ManagerBasedRlEnv(cfg=env_cfg, device=device)
    env = RslRlVecEnvWrapper(env, clip_actions=agent_cfg.clip_actions)
    runner_cls = load_runner_cls(TASK_ID) or MjlabOnPolicyRunner
    runner = runner_cls(env, asdict(agent_cfg), device=device)
    runner.load(str(ckpt), load_cfg={"actor": True}, strict=True, map_location=device)
    policy = runner.get_inference_policy(device=device)
    base = env.unwrapped

    print("\n== timing ==")
    print("step_dt (seconds per policy step):", getattr(base, "step_dt", "?"))
    print("episode_length_s:", base.cfg.episode_length_s)

    print("\n== terminations / events ==")
    tm = getattr(base, "termination_manager", None)
    print("termination terms:", getattr(tm, "active_terms", short(tm)))
    em = getattr(base, "event_manager", None)
    print("event manager attrs:", short(em))

    print("\n== command ==")
    cm = base.command_manager
    print("command manager attrs:", short(cm))
    try:
        term = cm.get_term("twist")
        print("twist term attrs:", short(term))
        print("twist command tensor shape:", tuple(term.command.shape))
    except Exception as e:  # noqa: BLE001
        print("could not get twist term:", repr(e))

    print("\n== robot ==")
    try:
        robot = base.scene["robot"]
        print("robot.data attrs with 'root':", [a for a in short(robot.data) if "root" in a])
    except Exception as e:  # noqa: BLE001
        print("could not read robot:", repr(e))

    print("\n== run 3 seconds ==")
    obs = env.get_observations()
    print("obs type:", type(obs).__name__)
    for i in range(150):
        with torch.no_grad():
            actions = policy(obs)
        out = env.step(actions)
        if i == 0:
            print("step() returned", len(out), "items:", [type(x).__name__ for x in out])
            if len(out) == 4:
                print("extras keys:", list(out[3].keys())[:15])
        obs = out[0]
    print("done. nothing was scored.")


if __name__ == "__main__":
    main()
