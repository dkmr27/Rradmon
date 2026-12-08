# Regenerates stamptab.go and testdata/stampvec.txt from RNS RNS/Stamps.py.
# Reads the table as numbers (no RNS code is run) and checks RNS's digest.
# Usage (from internal/reticulum): python -I testdata/gentab.py path/to/Stamps.py testdata
#   then move testdata/stamptab.go to this folder.
import sys, re, hashlib, bisect, random
src = open(sys.argv[1], encoding="utf-8").read()
body = src[src.index("TAB = ("):]
body = body[:body.index(")")]
TAB = [int(x, 16) for x in re.findall(r"0x[0-9a-fA-F]+", body)]
assert len(TAB) == 256 and TAB[0] == 1 << 33
assert hashlib.sha256(",".join(str(v) for v in TAB).encode()).hexdigest() == "55ba3ce1df224895b0dfdc102eb4359fc2f5a7efefee68df0cc90c8a8ac24f48"

def stamp_value(workblock, stamp):  # transcribed from RNS 1.6.2 Stamps.stamp_value
    hn = int.from_bytes(hashlib.sha256(workblock + stamp).digest(), "big")
    if hn == 0: return 256
    nb = 34
    bl = hn.bit_length()
    lz = 256 - bl
    mn = hn >> (bl - nb) if bl > nb else hn << (nb - bl)
    return (((lz + 1) << 8) - bisect.bisect_right(TAB, mn)) / 256

out = sys.argv[2]
with open(out + "/stamptab.go", "w", newline="\n") as f:
    f.write("package reticulum\n\n// Generated from RNS 1.6.2 RNS/Stamps.py (TAB); do not edit.\n// TAB[f] = floor(2^33 * 2^(f/256)); stamp_test.go checks its digest.\n\nvar stampTab = [256]uint64{\n")
    for i in range(0, 256, 6):
        f.write("\t" + " ".join("0x%x," % v for v in TAB[i:i+6]) + "\n")
    f.write("}\n")
random.seed(162)
vec = []
for i in range(40):
    m = random.randbytes(90); s = random.randbytes(14)
    vec.append((m, s, stamp_value(m, s)))
m = bytes(range(90)); n = 0
while sum(1 for v in vec if v[2] >= 12) < 3:
    s = n.to_bytes(14, "big"); v = stamp_value(m, s)
    if v >= 12: vec.append((m, s, v))
    n += 1
with open(out + "/stampvec.txt", "w", newline="\n") as f:
    for m, s, v in vec: f.write(f"{m.hex()} {s.hex()} {v!r}\n")
print("ok", len(vec), [v for _, _, v in vec[-3:]])
