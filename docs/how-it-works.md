# How it works

```
 "six steep stairs        ┌─────────────┐   JSON    ┌───────────────┐   ┌──────────────┐
  going up, wet"   ─────► │  Cloudflare │ ───────►  │ scale + clamp │──►│ terrain built│
  or a photo              │  Worker     │  fixed    │ (plain code)  │   │ in MuJoCo    │
                          │  (Gemini)   │  fields   └───────────────┘   └──────┬───────┘
                          └─────────────┘                                      │
                                                                               ▼
                    ┌─────────────┐   12 joint targets   ┌───────────────────────────┐
                    │ ONNX policy │ ◄─── 153 inputs ───  │ MuJoCo (WASM) @ 50 Hz     │
                    │ (browser)   │ ───────────────────► │ + three.js rendering      │
                    └─────────────┘                      └─────────────┬─────────────┘
                                                                       ▼
                                                        finished ✔  or  fell ✘ → crash log
```

1. **Describe** the ground in a sentence or upload a photo (or pick a preset).
2. **Interpret.** A small Cloudflare Worker asks Gemini to fill a fixed schema (ground type, stair height, slope angle, grip, and so on). Anything the input does not say stays empty; the AI never invents numbers.
3. **Adapt.** The browser converts real-world sizes to the robot's scale (a 17 cm house step becomes about 7.5 cm) and clamps everything to the ranges the policy was trained on. Every change is shown to you.
4. **Run.** The same MuJoCo physics used in training steps the robot at 200 Hz while the policy decides at 50 Hz.
5. **Learn from failure.** Falls are detected, logged with their challenge, and can be replayed or exported.
