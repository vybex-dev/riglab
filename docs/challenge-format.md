# Challenge format

A challenge is one small JSON object. The same object builds the ground, is stored in the crash log, and is what the AI fills in. The `seed` makes the same challenge always build the same ground.

```json
{
  "ground": "stairs",
  "direction": "up",
  "rise_cm": 5,
  "tread_cm": 35,
  "steps": 6,
  "slope_deg": 8,
  "rough_cm": 2,
  "grip": 1.0,
  "speed_mps": 0.5,
  "seed": 1,
  "note": "six stairs going up"
}
```

Values outside the trained range are clamped to the nearest edge:

| Field | Range |
|---|---|
| `rise_cm` | 3 – 8 |
| `tread_cm` | 30 – 50 (the foot is 26 cm long) |
| `steps` | 1 – 12 |
| `slope_deg` | 0 – 15 (mountain: 5 – 15) |
| `rough_cm` | 0 – 5 |
| `grip` | 0.3 – 1.2 |
| `speed_mps` | 0 – 1.0 |
