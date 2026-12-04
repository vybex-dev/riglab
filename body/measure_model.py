"""Measure RobotExpressive.glb and write body/measurements.json.

Phase 1, step 1 of the riglab build guide.

What it does, in plain words:
  1. Opens the .glb file (a zip-like bundle: a JSON "map" plus raw vertex data).
  2. Walks the bone tree and works out where every bone sits in the world.
  3. Looks at every mesh (the visible shapes) and finds its size in the world.
  4. Scales everything so the robot is 1.2 m tall (the plan's target size).
  5. Saves the numbers the body generator (step 2) will read.

Run from the repo root:  uv run python body/measure_model.py
Needs only numpy, which mjlab already installs.
"""

import json
import struct
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
GLB = ROOT / "web" / "public" / "models" / "RobotExpressive.glb"
OUT = ROOT / "body" / "measurements.json"

TARGET_HEIGHT_M = 1.2  # the plan: scale the robot to 1.2 m tall


# ---------------------------------------------------------------- reading
def read_glb(path: Path):
    """Return (json_map, binary_blob) from a .glb file."""
    data = path.read_bytes()
    magic, _version, _length = struct.unpack("<4sII", data[:12])
    if magic != b"glTF":
        raise ValueError(f"{path} is not a .glb file")
    offset, doc, blob = 12, None, b""
    while offset < len(data):
        size, kind = struct.unpack("<I4s", data[offset : offset + 8])
        chunk = data[offset + 8 : offset + 8 + size]
        if kind == b"JSON":
            doc = json.loads(chunk)
        elif kind == b"BIN\x00":
            blob = chunk
        offset += 8 + size
    return doc, blob


def read_positions(doc, blob, accessor_index):
    """Read an accessor of 3D points (vertex positions) into an (N, 3) array."""
    acc = doc["accessors"][accessor_index]
    view = doc["bufferViews"][acc["bufferView"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", 12)
    count = acc["count"]
    raw = np.frombuffer(blob, dtype=np.uint8, count=stride * count, offset=start)
    raw = raw.reshape(count, stride)[:, :12].copy()
    return raw.view("<f4").reshape(count, 3).astype(np.float64)


# ------------------------------------------------------------- transforms
def local_matrix(node):
    """4x4 matrix for one node: scale, then rotate, then move."""
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    t = node.get("translation", [0, 0, 0])
    s = node.get("scale", [1, 1, 1])
    rot = np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )
    m = np.eye(4)
    m[:3, :3] = rot * np.array(s)  # scales each column
    m[:3, 3] = t
    return m


def world_matrices(doc):
    """World matrix for every node (parent chain multiplied down the tree)."""
    nodes = doc["nodes"]
    world = [None] * len(nodes)

    def visit(i, parent):
        world[i] = parent @ local_matrix(nodes[i])
        for child in nodes[i].get("children", []):
            visit(child, world[i])

    for root in doc["scenes"][doc["scene"]]["nodes"]:
        visit(root, np.eye(4))
    return world


# ------------------------------------------------------------------- main
def main():
    doc, blob = read_glb(GLB)
    nodes = doc["nodes"]
    world = world_matrices(doc)

    # Bone positions in the file's own units (metres, Y-up like three.js).
    bones = {}
    for i, n in enumerate(nodes):
        name = n.get("name", f"node{i}")
        if name in ("RootNode", "RobotArmature", "Hand.L", "Hand.R"):
            continue  # containers, not body parts
        bones[i] = (name, world[i][:3, 3].copy())

    # Meshes: gather every vertex in world space, per mesh-bearing node.
    meshes = {}
    for i, n in enumerate(nodes):
        if "mesh" not in n or "skin" in n:
            continue  # skinned hands need special care; we fix the hands anyway
        pts = []
        for prim in doc["meshes"][n["mesh"]]["primitives"]:
            p = read_positions(doc, blob, prim["attributes"]["POSITION"])
            ph = np.c_[p, np.ones(len(p))]
            pts.append((ph @ world[i].T)[:, :3])
        pts = np.vstack(pts)
        meshes[i] = (n.get("name", f"node{i}"), pts)

    # Total height = lowest to highest vertex of all rigid meshes.
    all_pts = np.vstack([m[1] for m in meshes.values()])
    lo, hi = all_pts.min(axis=0), all_pts.max(axis=0)
    raw_height = hi[1] - lo[1]
    scale = TARGET_HEIGHT_M / raw_height
    floor_y = lo[1]

    def to_robot(p):
        """File coords -> robot metres: feet on the floor, scaled to 1.2 m."""
        return ((np.asarray(p) - np.array([0, floor_y, 0])) * scale).tolist()

    report = {
        "source": str(GLB.relative_to(ROOT)),
        "axes_note": "numbers are in the file's axes (three.js): x = robot's left, y = up, z = forward. MuJoCo uses x = forward, y = left, z = up, so (x, y, z) -> MuJoCo (z, x, y).",
        "raw_height_in_file_units": round(float(raw_height), 5),
        "scale_to_1p2m": round(float(scale), 5),
        "target_height_m": TARGET_HEIGHT_M,
        "bones": {
            f"{i}:{name}": [round(v, 4) for v in to_robot(pos)]
            for i, (name, pos) in bones.items()
        },
        "meshes": {},
    }

    for i, (name, pts) in meshes.items():
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        mn_r, mx_r = to_robot(mn), to_robot(mx)
        size = [mx_r[k] - mn_r[k] for k in range(3)]
        report["meshes"][f"{i}:{name}"] = {
            "min": [round(v, 4) for v in mn_r],
            "max": [round(v, 4) for v in mx_r],
            "size_xyz": [round(v, 4) for v in size],
            "center": [round((mn_r[k] + mx_r[k]) / 2, 4) for k in range(3)],
        }

    # Handy limb lengths, found by node index so duplicate names don't confuse us.
    P = lambda i: np.array(to_robot(world[i][:3, 3]))  # noqa: E731
    dist = lambda a, b: float(np.linalg.norm(P(a) - P(b)))  # noqa: E731
    report["key_numbers"] = {
        "hip_height_m": round(float(P(55)[1]), 4),  # UpperLeg.L joint
        "knee_height_m": round(float(P(57)[1]), 4),  # LowerLeg.L joint
        "ankle_height_m": round(float(P(3)[1]), 4),  # Foot.L joint
        "thigh_length_m": round(dist(55, 57), 4),
        "shin_length_m": round(dist(57, 59), 4),
        "hip_half_width_m": round(abs(float(P(55)[0] - P(60)[0])) / 2, 4),
        "head_top_m": round(float(report["meshes"]["13:Head"]["max"][1]), 4),
        "head_height_m": round(float(report["meshes"]["13:Head"]["size_xyz"][1]), 4),
        "foot_length_m": round(float(report["meshes"]["4:Foot.L"]["size_xyz"][2]), 4),
        "foot_width_m": round(float(report["meshes"]["4:Foot.L"]["size_xyz"][0]), 4),
    }

    OUT.write_text(json.dumps(report, indent=2))
    print(f"Saved {OUT.relative_to(ROOT)}")
    print(f"Raw height {raw_height:.4f} file units -> scale {scale:.4f} -> {TARGET_HEIGHT_M} m")
    for k, v in report["key_numbers"].items():
        print(f"  {k:18s} {v}")


def check_against_plan():
    """Compare the saved numbers with what riglab_Plan.pdf expects."""
    k = json.loads(OUT.read_text())["key_numbers"]
    checks = [
        ("hip height near 0.40 m", k["hip_height_m"], 0.40, 0.02),
        ("head is about 39% of height", k["head_height_m"] / TARGET_HEIGHT_M, 0.39, 0.02),
        ("foot about 0.26 m long", k["foot_length_m"], 0.26, 0.02),
    ]
    print("\nChecks against the plan:")
    ok = True
    for label, got, want, tol in checks:
        good = abs(got - want) <= tol
        ok &= good
        print(f"  [{'OK' if good else 'FAIL'}] {label}: got {got:.3f}, expected {want}")
    if not ok:
        raise SystemExit("Measurements disagree with the plan - look before building on them.")


if __name__ == "__main__":
    main()
    check_against_plan()
