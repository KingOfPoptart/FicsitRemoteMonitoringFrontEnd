// Finds the caves and their entrances from geometry alone. Each area is cut into cells of 35 to 50 cm; rock
// and landscape fill some of them. A free cell with nothing above it is "outside"; one with a rock ceiling facing it
// is "covered". A cave is the covered air you can walk through starting inside a cave volume, and an entrance is
// where that air meets the outside.
using System.Numerics;
using System.Text.Json;

record Entrance(Vector3 At, float Width, float Height, bool Roof, float Depth, float Size)
{
    public bool Blast;   // closed by rocks that have to be blown up
}
record Cave(string Name, List<List<Vector2>> Outlines, List<Entrance> Entrances, float Area, float Top, float Bottom)
{
    public HashSet<(int, int)> Plan = [];   // the 2 m squares of the map it covers
    public float Depth, Volume; public bool Cut, Marked;   // m to its farthest point from the outside; cut off by the edge of the box; in a cave volume
    public List<Vector3> Plugs = [];   // rocks to blow up in the passages further in
}

class Finder(Game game)
{
    static float S = 0.35f;            // cell size, m (a little more where a group of caves wouldn't fit in one array)
    const float Margin = 75;           // world looked at around the volumes, m
    const int Arch = 15;               // m
    const int Tall = 45;               // m
    const int Reach = 60;              // metres the air is followed past the cave volumes (they often stop short of the mouth)
    const byte XP = 1, XN = 2, YP = 4, YN = 8, ZP = 16, ZN = 32;                  // before the look-around: surfaces, by the way they face
    const byte Covered = 8, Sky = 16, InVolume = 32, Walk = 64, In = 128, Rock = 0;   // after it: what each cell is

    /// <summary>Volumes that touch each other, as groups.</summary>
    static List<List<Volume>> Groups(List<Volume> vs)
    {
        var left = new List<Volume>(vs); var groups = new List<List<Volume>>();
        while (left.Count > 0)
        {
            var g = new List<Volume> { left[^1] }; left.RemoveAt(left.Count - 1);
            for (var i = 0; i < g.Count; i++)
                for (var j = left.Count - 1; j >= 0; j--)
                    if (Touch(g[i].Lo - new Vector3(10), g[i].Hi + new Vector3(10), left[j].Lo, left[j].Hi)) { g.Add(left[j]); left.RemoveAt(j); }
            groups.Add(g);
        }
        return groups;
    }
    static bool Touch(Vector3 al, Vector3 ah, Vector3 bl, Vector3 bh) =>
        al.X <= bh.X && ah.X >= bl.X && al.Y <= bh.Y && ah.Y >= bl.Y && al.Z <= bh.Z && ah.Z >= bl.Z;

    /// <summary>Everything that looks like a cave, area by area. Each area is saved in the work folder once it's done, so a
    /// scan that was stopped carries on where it was, and two can share the work.</summary>
    public List<Cave> Run(string work)
    {
        var jobs = new List<(string Name, List<Volume> Vols, Vector3 Lo, Vector3 Hi)>();
        foreach (var g in Groups(game.Volumes).OrderByDescending(g => g.Count))
            jobs.Add((g[0].Name, g, g.Aggregate(new Vector3(1e9f), (a, v) => Vector3.Min(a, v.Lo)) - new Vector3(Margin), g.Aggregate(new Vector3(-1e9f), (a, v) => Vector3.Max(a, v.Hi)) + new Vector3(Margin)));
        // some caves have no volume: look over the whole map for them, a square at a time
        const float Tile = 400, Over = 80;
        var rocks = game.Pieces.Where(p => p.Closed).ToList(); var land = game.Pieces.Where(p => p.Name == "Landscape").ToList();
        float x0 = land.Min(p => p.Lo.X), x1 = land.Max(p => p.Hi.X), y0 = land.Min(p => p.Lo.Y), y1 = land.Max(p => p.Hi.Y);
        for (var y = y0; y < y1; y += Tile) for (var x = x0; x < x1; x += Tile)
        {
            Vector3 lo = new(x - Over, y - Over, -1e9f), hi = new(x + Tile + Over, y + Tile + Over, 1e9f);
            var r = rocks.Where(p => Touch(p.Lo, p.Hi, lo, hi)).ToList(); var l = land.Where(p => Touch(p.Lo, p.Hi, lo, hi)).ToList();
            if (r.Count == 0 || l.Count == 0) continue;
            lo.Z = l.Min(p => p.Lo.Z) - 3; hi.Z = Math.Max(r.Max(p => p.Hi.Z), lo.Z + 10) + 3;
            jobs.Add(($"tile {x + Tile / 2:F0} {y + Tile / 2:F0}", [], lo, hi));
        }
        Console.Error.WriteLine($"{game.Volumes.Count} cave volumes, {game.Pieces.Count} rocks and landscape tiles: {jobs.Count} areas to look through");
        Directory.CreateDirectory(work); var json = new JsonSerializerOptions { IncludeFields = true };
        foreach (var j in jobs)
        {
            var file = Path.Combine(work, j.Name + ".json"); if (File.Exists(file)) continue;
            FileStream taken; try { taken = new FileStream(file + ".lock", FileMode.OpenOrCreate, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose); } catch (IOException) { continue; }   // another scan is on it
            using (taken)
            {
                if (File.Exists(file)) continue;
                File.WriteAllText(file + ".tmp", JsonSerializer.Serialize(Find(j.Vols, j.Lo, j.Hi, j.Name), json)); File.Move(file + ".tmp", file);
            }
        }
        return [.. jobs.Where(j => File.Exists(Path.Combine(work, j.Name + ".json"))).SelectMany(j => JsonSerializer.Deserialize<List<Cave>>(File.ReadAllText(Path.Combine(work, j.Name + ".json")), json)!.Select(c => { c.Marked = j.Vols.Count > 0; return c; }))];
    }

    List<Cave> Find(List<Volume> vols, Vector3 lo, Vector3 hi, string tag)
    {
        S = vols.Count > 0 ? 0.35f : 0.5f; while ((double)(hi.X - lo.X + S) * (hi.Y - lo.Y + S) * (hi.Z - lo.Z + S) / (S * S * S) > 2.0e9) S += 0.05f;
        int nx = (int)((hi.X - lo.X) / S) + 1, ny = (int)((hi.Y - lo.Y) / S) + 1, nz = (int)((hi.Z - lo.Z) / S) + 1;
        long size = (long)nx * ny * nz;
        var c = new byte[size]; var rock = new sbyte[size];   // rock: going down a column, +1 where a rock starts, -1 where it ends

        int dy = nx, dz = nx * ny; int[] near = [1, -1, dy, -dy, dz, -dz];
        // the lowest surface above the box in each column, and which way it faces
        var overZ = new float[dz]; var over = new byte[dz]; Array.Fill(overZ, float.MaxValue);

        Parallel.ForEach(game.Pieces.Where(p => p.Lo.X <= hi.X && p.Hi.X >= lo.X && p.Lo.Y <= hi.Y && p.Hi.Y >= lo.Y && p.Hi.Z >= lo.Z), p =>
        {
            var t = p.Corners();
            for (var i = 0; i < t.Length; i += 3)
            {
                Vector3 a = t[i], u = t[i + 1] - a, v = t[i + 2] - a;
                var tl = Vector3.Min(a, Vector3.Min(t[i + 1], t[i + 2])); var th = Vector3.Max(a, Vector3.Max(t[i + 1], t[i + 2]));
                if (!Touch(tl, th, lo, new Vector3(hi.X, hi.Y, float.MaxValue))) continue;
                var n = Vector3.Cross(u, v); if (n.LengthSquared() < 1e-9f) continue;
                n = Vector3.Normalize(n);
                var f = (byte)((n.X > .15f ? XP : n.X < -.15f ? XN : 0) | (n.Y > .15f ? YP : n.Y < -.15f ? YN : 0) | (n.Z > .15f ? ZP : n.Z < -.15f ? ZN : 0));
                if (p.Closed && MathF.Abs(n.Z) > 1e-6f)   // the columns whose middle goes through this triangle
                {
                    double det = (double)u.X * v.Y - (double)u.Y * v.X;
                    int xa = Math.Max(0, (int)((tl.X - lo.X) / S - .5f)), xb = Math.Min(nx - 1, (int)((th.X - lo.X) / S)), ya = Math.Max(0, (int)((tl.Y - lo.Y) / S - .5f)), yb = Math.Min(ny - 1, (int)((th.Y - lo.Y) / S));
                    for (var y = ya; y <= yb; y++) for (var x = xa; x <= xb; x++)
                    {
                        double px = lo.X + (x + .50137) * S - a.X, py = lo.Y + (y + .49871) * S - a.Y;
                        double s = (px * v.Y - py * v.X) / det, r = (u.X * py - u.Y * px) / det;
                        if (s < 0 || r < 0 || s + r > 1) continue;
                        var z = (int)Math.Floor((a.Z + s * u.Z + r * v.Z - lo.Z) / S - .5); if (z < 0) continue;
                        Add(ref rock[x + y * dy + Math.Min(z, nz - 1) * dz], n.Z > 0 ? 1 : -1);
                    }
                }
                int nu = (int)(u.Length() / (S * .45f)) + 1, nv = (int)(v.Length() / (S * .45f)) + 1; int m = Math.Max(nu, nv);
                for (var j = 0; j <= m; j++)
                {
                    var r0 = a + u * ((float)j / m); var len = (1 - (float)j / m);
                    for (var k = 0; k <= m - j; k++)
                    {
                        var q = r0 + v * ((float)k / m);
                        int x = (int)MathF.Floor((q.X - lo.X) / S), y = (int)MathF.Floor((q.Y - lo.Y) / S), z = (int)MathF.Floor((q.Z - lo.Z) / S);
                        if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny) continue;
                        if (z >= nz) { if ((f & (ZP | ZN)) != 0) { var o = x + y * dy; if (q.Z < overZ[o]) lock (over) if (q.Z < overZ[o]) { overZ[o] = q.Z; over[o] = f; } } continue; }
                        var w = x + y * dy + z * dz;
                        Mark(ref c[w], f);
                    }
                }
            }
        });

        // Look from every cell in six directions at the first surface there. In the open and in caves that's the front of
        // a rock; in the hollow under the map (and inside half-open pieces) some of it is the back of the landscape.
        // see: fronts in the low 4 bits, backs in the high ones.
        var see = new byte[size];
        void Look(int at, int step, int n, byte front, byte back, int state)   // front: the facing a surface already passed turns to us
        {
            for (int k = 0, i = at; k < n; k++, i += step) state = One(i, front, back, state);
        }
        int One(int i, byte front, byte back, int state)
        {
            var b = c[i];
            if (b != 0) return (b & front) != 0 ? 1 : (b & back) != 0 ? 16 : state;
            if (see[i] == 254) return 1;   // open sky is as good as a front
            if (see[i] != 255) see[i] += (byte)state;
            return state;
        }
        Parallel.For(0, ny, y =>
        {
            for (var x = 0; x < nx; x++)
            {
                int o = x + y * dy, inside = 0, up = (over[o] & ZN) != 0 ? 1 : (over[o] & ZP) != 0 ? 16 : 0;
                for (var z = nz - 1; z >= 0; z--)
                {
                    var i = o + z * dz; inside += rock[i];
                    var surface = c[i] != 0;
                    up = One(i, ZN, ZP, up);
                    if (surface || inside > 0) see[i] = 255;
                    else if (up == 0) see[i] = 254;
                }
                for (int z = 0, down = 0; z < nz; z++) { var i = o + z * dz; down = One(i, ZP, ZN, down); if (down == 0 && c[i] == 0 && see[i] < 254) see[i] += 48; }   // no ground below at all: under the map
            }
        });
        Parallel.For(0, nz, z =>
        {
            for (var y = 0; y < ny; y++) { var o = y * dy + z * dz; Look(o, 1, nx, XP, XN, 0); Look(o + nx - 1, -1, nx, XN, XP, 0); }
            for (var x = 0; x < nx; x++) { var o = x + z * dz; Look(o, dy, ny, YP, YN, 0); Look(o + (ny - 1) * dy, -dy, ny, YN, YP, 0); }
        });
        rock = null;
        Parallel.For(0, nz, z => { for (var i = z * dz; i < (z + 1) * dz; i++) c[i] = see[i] == 255 ? Rock : see[i] == 254 ? Sky : Covered; });

        // Clear cases of each (caves see fronts all round, the hollow sees at least two backs) claim the cells around
        // them, through the widest passages first: rock pieces don't join perfectly, but a gap is narrower than a cave
        const byte Cave = 1, Hollow = 2; const int Wide = 7;
        var room = new byte[size];   // how many cells away the nearest rock is, up to Wide
        Parallel.For(0, nz, z => { for (var i = z * dz; i < (z + 1) * dz; i++) room[i] = c[i] == Rock ? (byte)0 : (byte)Wide; });
        Distance(room, nx, ny, nz);
        Parallel.For(0, nz, z => { for (var i = z * dz; i < (z + 1) * dz; i++) see[i] = see[i] >= 254 ? (byte)(255 - see[i]) : room[i] >= 2 && see[i] == 6 ? Cave : see[i] >= 48 || see[i] >= 16 && (see[i] & 15) <= 3 ? Hollow : (byte)0; });
        var todo = new Stack<int>[Wide + 1]; for (var k = 0; k <= Wide; k++) todo[k] = new();
        for (var i = dz; i < c.Length - dz; i++) if (see[i] != 0 && c[i] != Rock) foreach (var d in near) if (see[i + d] == 0 && c[i + d] != Rock) { todo[room[i]].Push(i); break; }
        for (var k = Wide; k > 0;)
        {
            if (!todo[k].TryPop(out var i)) { k--; continue; }
            foreach (var d in near)
            {
                var j = i + d; if (j < dz || j >= c.Length - dz || see[j] != 0 || c[j] == Rock) continue;
                see[j] = see[i]; todo[Math.Min(k, (int)room[j])].Push(j);
            }
        }
        Parallel.For(0, nz, z => { for (var i = z * dz; i < (z + 1) * dz; i++) if (see[i] == Hollow && c[i] == Covered) c[i] = Rock; });
        see = null; room = null;
        Parallel.For(1, nz - 1, z =>
        {
            foreach (var v in vols)
            {
                if (v.Lo.Z > lo.Z + z * S || v.Hi.Z < lo.Z + z * S) continue;
                int x0 = Math.Max(1, (int)((v.Lo.X - lo.X) / S)), x1 = Math.Min(nx - 2, (int)((v.Hi.X - lo.X) / S) + 1), y0 = Math.Max(1, (int)((v.Lo.Y - lo.Y) / S)), y1 = Math.Min(ny - 2, (int)((v.Hi.Y - lo.Y) / S) + 1);
                for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++)
                {
                    var i = x + y * dy + z * dz; if ((c[i] & (Covered | InVolume)) != Covered) continue;
                    var q = lo + new Vector3(x + .5f, y + .5f, z + .5f) * S;
                    foreach (var part in v.Parts) if (Array.TrueForAll(part, pl => Vector3.Dot(pl.Normal, q) + pl.D <= 0)) { c[i] |= InVolume; break; }
                }
            }
        });
        if (vols.Count == 0) Deep(c, near, dz);
        // past the volumes, a rock arch high overhead doesn't make it a cave
        Parallel.For(0, ny, y =>
        {
            for (var x = 0; x < nx; x++)
            {
                var o = x + y * dy; var roof = overZ[o] > 1e6f ? nz : nz + (int)((overZ[o] - hi.Z) / S);
                for (var z = nz - 1; z >= 0; z--)
                {
                    ref var b = ref c[o + z * dz];
                    if (b == Rock) roof = z; else if ((b & (Covered | InVolume)) == Covered && (roof - z) * S > Arch) b = Sky;
                }
            }
        });
        // a crouching player fits through about 1 m; a cell counts as rock if any surface passes through it, so one free
        // cell with another above it is enough
        Parallel.For(1, nz - 1, z =>
        {
            for (var y = 1; y < ny - 1; y++) for (var x = 1; x < nx - 1; x++)
            {
                var i = x + y * dy + z * dz;
                if ((c[i] & (Covered | Sky)) != 0 && ((c[i + dz] | c[i - dz]) & (Covered | Sky)) != 0) c[i] |= Walk;
            }
        });

        var found = new List<Cave>();
        for (var start = 0; start < c.Length; start++)
        {
            if ((c[start] & (InVolume | Covered | Walk | In)) != (InVolume | Covered | Walk)) continue;
            // flood the covered air: first all of it inside volumes, then a little way past them
            var cells = new List<int> { start }; c[start] |= In; var edge = new List<int>(); var mouth = new HashSet<int>();
            for (var pass = 0; pass * S <= Reach; pass++)
            {
                var from = pass == 0 ? cells : edge; var next = new List<int>();
                for (var h = 0; h < from.Count; h++)
                {
                    var i = from[h];
                    foreach (var d in near)
                    {
                        var j = i + d; var b = c[j];
                        if ((b & Walk) == 0) continue;
                        if ((b & Sky) != 0) { mouth.Add(i); continue; }
                        if ((b & (Covered | In)) != Covered) continue;
                        if ((b & InVolume) != 0) { c[j] |= In; cells.Add(j); if (pass > 0) from.Add(j); }
                        else if (pass == 0) { next.Add(j); c[j] |= In; }
                        else { next.Add(j); c[j] |= In; }
                    }
                }
                foreach (var j in next) cells.Add(j);
                edge = next;
            }
            if (cells.Count * S * S * S < 150) continue;
            var cave = Describe(c, cells, mouth, edge, lo, nx, ny, nz, near, (int)((vols.Count > 0 ? 6 : 1) / S));
            if (cave == null) continue;
            var mid = cells.Aggregate(Vector3.Zero, (a, i) => a + Pos(i, lo, nx, ny) / cells.Count);
            var name = vols.OrderBy(v => Vector3.Distance(Vector3.Clamp(mid, v.Lo, v.Hi), mid) + (v.Name.Contains("Ambient") ? 5 : 0) + (v.Hi - v.Lo).Length() * .01f).FirstOrDefault()?.Name ?? tag;
            found.Add(cave with { Name = name });
        }
        Console.Error.WriteLine($"  {nx}x{ny}x{nz}: {found.Count} caves, {found.Sum(f => f.Entrances.Count)} entrances ({tag}{(vols.Count > 1 ? $" +{vols.Count - 1}" : "")})");
        return found;
    }

    /// <summary>With no volume to say where the cave is: covered air at least 20 m from the open counts as one.
    /// Under a roof more than Tall m up it's still open: the map has plateaus on stilts and overhanging cliffs that high.</summary>
    static void Deep(byte[] c, int[] near, int dz)
    {
        Parallel.For(0, dz, o =>
        {
            for (int z = 0, from = 0, nz = c.Length / dz; z <= nz; z++)
            {
                if (z < nz && c[o + z * dz] == Covered) continue;
                if ((z - from) * S > Tall) for (var i = from; i < z; i++) c[o + i * dz] = Sky;
                from = z + 1;
            }
        });
        var now = new List<int>(); var next = new List<int>(); const byte Seen = In;
        for (var i = dz; i < c.Length - dz; i++) if (c[i] == Covered) foreach (var d in near) if (c[i + d] == Sky) { now.Add(i); break; }
        foreach (var i in now) c[i] |= Seen;
        for (var k = 1; k * S < 20; k++)
        {
            foreach (var i in now) foreach (var d in near) { var j = i + d; if (j >= dz && j < c.Length - dz && c[j] == Covered) { c[j] |= Seen; next.Add(j); } }
            (now, next) = (next, now); next.Clear();
        }
        Parallel.For(0, c.Length / dz, z => { for (var i = z * dz; i < (z + 1) * dz; i++) if (c[i] == Covered) c[i] |= InVolume; else if ((c[i] & Seen) != 0) c[i] = Covered; });
    }

    /// <summary>Distance to the nearest 0 cell, measured like a chess king moves; a starts as 0 or the maximum.</summary>
    static void Distance(byte[] a, int nx, int ny, int nz)
    {
        int dy = nx, dz = nx * ny; var max = a.Max(); var b = new byte[a.Length];
        // the chess distance is at most k where any cell within k steps along x, then y, then z is 0: erode one step at a time
        for (byte k = 1; k < max; k++)
        {
            Parallel.For(0, nz, z =>
            {
                for (var y = 0; y < ny; y++) for (int i = y * dy + z * dz, e = i + nx, x = i; x < e; x++)
                    b[x] = (byte)(a[x] < k || x > i && a[x - 1] < k || x < e - 1 && a[x + 1] < k ? 1 : 0);
            });
            Parallel.For(0, nz, z =>
            {
                for (var y = 0; y < ny; y++) for (int i = y * dy + z * dz, e = i + nx; i < e; i++)
                {
                    if (a[i] <= k) continue;
                    if (b[i] + (y > 0 ? b[i - dy] : 0) + (y < ny - 1 ? b[i + dy] : 0) > 0) { a[i] = k; continue; }
                    if (z > 0 && b[i - dz] + (y > 0 ? b[i - dz - dy] : 0) + (y < ny - 1 ? b[i - dz + dy] : 0) > 0 ||
                        z < nz - 1 && b[i + dz] + (y > 0 ? b[i + dz - dy] : 0) + (y < ny - 1 ? b[i + dz + dy] : 0) > 0) a[i] = k;
                }
            });
        }
    }

    static void Mark(ref byte b, byte f)
    {
        for (var was = b; (was & f) == 0;) { var now = Interlocked.CompareExchange(ref b, (byte)(was | f), was); if (now == was) return; was = now; }
    }

    static void Add(ref sbyte b, int d)
    {
        for (var was = b; ;) { var now = Interlocked.CompareExchange(ref b, (sbyte)(was + d), was); if (now == was) return; was = now; }
    }

    static Vector3 Pos(int i, Vector3 lo, int nx, int ny) => lo + new Vector3(i % nx + .5f, i / nx % ny + .5f, i / (nx * ny) + .5f) * S;

    static Cave? Describe(byte[] c, List<int> cells, HashSet<int> mouth, List<int> edge, Vector3 lo, int nx, int ny, int nz, int[] near, int rim)
    {
        // neighbouring mouth cells (2 m apart at most) are one entrance
        var groups = new List<List<int>>(); var left = new HashSet<int>(mouth); int dy = nx, dz = nx * ny, R = (int)MathF.Round(2 / S);
        while (left.Count > 0)
        {
            var g = new List<int> { left.First() }; left.Remove(g[0]); groups.Add(g);
            for (var h = 0; h < g.Count; h++)
                for (var z = -R; z <= R; z++) for (var y = -R; y <= R; y++) for (var x = -R; x <= R; x++)
                    if (left.Remove(g[h] + x + y * dy + z * dz)) g.Add(g[h] + x + y * dy + z * dz);
        }
        // how far every cell is from the outside, and by which entrance
        var depth = new Dictionary<int, (int D, int By)>(cells.Count); foreach (var i in cells) depth[i] = (-1, -1);
        var q = new Queue<int>(); var deep = new int[groups.Count + 1]; var deepest = 0;
        for (var k = 0; k < groups.Count; k++) foreach (var i in groups[k]) { depth[i] = (0, k); q.Enqueue(i); }
        foreach (var i in edge) if (depth[i].D < 0) { depth[i] = (0, groups.Count); q.Enqueue(i); }
        while (q.TryDequeue(out var i)) { var (D, By) = depth[i]; foreach (var d in near) if (depth.TryGetValue(i + d, out var v) && v.D < 0) { deep[By] = deepest = D + 1; depth[i + d] = (D + 1, By); q.Enqueue(i + d); } }
        if (groups.Count + edge.Count > 0 && deepest * S < 12) return null;

        var entrances = new List<Entrance>();
        for (var k = 0; k < groups.Count; k++)
        {
            var g = groups[k]; if (g.Count * S * S < .6f) continue;
            var ps = g.Select(i => Pos(i, lo, nx, ny)).ToList();
            var a = ps.Aggregate((p, r) => Vector3.Min(p, r)); var b = ps.Aggregate((p, r) => Vector3.Max(p, r));
            var at = ps.Aggregate(Vector3.Zero, (p, r) => p + r / ps.Count);
            float w = new Vector2(b.X - a.X, b.Y - a.Y).Length() + S, hgt = b.Z - a.Z + S;
            if (w < .9f || hgt < .6f) continue;
            entrances.Add(new Entrance(at, w, hgt, Enclosed(c, g, near, dz, nx, ny, rim), deep[k] * S, g.Count * S * S));
        }
        var mask = new HashSet<(int, int)>(); int zl = int.MaxValue, zh = 0;
        var cut = false; foreach (var i in cells) { int x = i % nx, y = i / nx % ny; cut |= x < 2 || y < 2 || x > nx - 3 || y > ny - 3; mask.Add((x, y)); zl = Math.Min(zl, i / dz); zh = Math.Max(zh, i / dz); }
        return new Cave("", Outline.Trace(mask, lo, S), entrances, mask.Count * S * S, lo.Z + zh * S, lo.Z + zl * S)
        {
            Plan = [.. mask.Select(m => ((int)MathF.Floor((lo.X + m.Item1 * S) / 2), (int)MathF.Floor((lo.Y + m.Item2 * S) / 2)))], Depth = deepest * S, Volume = cells.Count * S * S * S, Cut = cut,
        };
    }

    // open to the sky but walled in (a hole in the roof): the outside air beside it, at its own height, doesn't lead away
    static bool Enclosed(byte[] c, List<int> mouth, int[] near, int dz, int nx, int ny, int rim)
    {
        int zTop = mouth.Max(i => i / dz); var seen = new HashSet<int>(); var q = new Queue<int>(); int sx = mouth[0] % nx, sy = mouth[0] / nx % ny;
        foreach (var i in mouth) foreach (var d in near) if ((c[i + d] & Sky) != 0 && (c[i + d] & Walk) != 0 && seen.Add(i + d)) q.Enqueue(i + d);
        while (q.TryDequeue(out var i))
        {
            int x = i % nx, y = i / nx % ny;
            if (mouth.Count > 0 && Math.Abs(x - sx) + Math.Abs(y - sy) > 60 / S) return false;
            foreach (var d in near)
            {
                var j = i + d; if (j < dz || j >= c.Length - dz || j / dz > zTop + rim) continue;
                if ((c[j] & (Sky | Walk)) == (Sky | Walk) && seen.Add(j)) q.Enqueue(j);
            }
        }
        return true;
    }
}
