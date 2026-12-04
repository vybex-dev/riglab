"""Print every reward in the riglab task (no training)."""
from mjlab.tasks.registry import load_env_cfg

cfg = load_env_cfg("Riglab-Velocity-Flat")
print(f"{'reward name':<28}{'weight':>10}")
print("-" * 38)
for name, term in cfg.rewards.items():
    print(f"{name:<28}{term.weight:>10}")
print("\nair_time settings:")
t = cfg.rewards["air_time"]
print("  weight:", t.weight)
for k, v in t.params.items():
    print(f"  {k}: {v}")
print("\nrandomisation events:")
for name, ev in cfg.events.items():
    print(f"\n{name}  (mode={ev.mode})")
    for k, v in ev.params.items():
        print(f"  {k}: {v}")