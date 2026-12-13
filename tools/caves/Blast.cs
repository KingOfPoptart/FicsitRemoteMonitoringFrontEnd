// Cracked rocks plug many cave entrances and passages until a player blows them up. The scan leaves them out, so it sees
// every cave as it is once they're gone; this works out where they were in the way. The surroundings of each group of rocks
// are cut into cells with and without them: if what was one space is then two, they're a plug.
using System.Collections.Concurrent;
using System.Numerics;

/// <summary>An opening closed by rocks: where they keep two spaces apart, and those spaces as 2 m cubes of the world.</summary>
record Plug(Vector3 At, Vector3 Lo, Vector3 Hi, HashSet<(int X, int Y, int Z)> A, HashSet<(int X, int Y, int Z)> B)
{
    public HashSet<(int X, int Y, int Z)>[] Sides => [A, B];
}

static class Blast
{
    const float S = .35f;        // cell size, m
    const float Around = 20;     // m looked at around the rocks: a way round them longer than that doesn't count
    const float Least = 60;      // m3: less than this behind a rock is a gap, not a place
    const float Beside = 8;      // m: a plug this close to an opening is in it

    public static List<Plug> Plugs(Game game)
    {
        var left = game.Blastable.OrderBy(p => p.Lo.X).ThenBy(p => p.Lo.Y).ThenBy(p => p.Lo.Z).ToList(); var groups = new List<List<Piece>>();
        while (left.Count > 0)
        {
            var g = new List<Piece> { left[^1] }; left.RemoveAt(left.Count - 1); groups.Add(g);
            for (var i = 0; i < g.Count; i++) for (var j = left.Count - 1; j >= 0; j--)
                if (Gap(g[i].Lo, g[i].Hi, left[j].Lo, left[j].Hi) < 1) { g.Add(left[j]); left.RemoveAt(j); }
        }
        var found = new ConcurrentBag<Plug>();
        Parallel.ForEach(groups, new ParallelOptions { MaxDegreeOfParallelism = 8 }, g => { foreach (var p in Test(game, g)) found.Add(p); });
        return [.. found.OrderBy(p => p.At.X).ThenBy(p => p.At.Y).ThenBy(p => p.At.Z)];
    }

    static float Gap(Vector3 al, Vector3 ah, Vector3 bl, Vector3 bh) => Vector3.Max(Vector3.Max(al - bh, bl - ah), Vector3.Zero).Length();

    static List<Plug> Test(Game game, List<Piece> rocks)
    {
        Vector3 rl = rocks.Aggregate(new Vector3(1e9f), (a, p) => Vector3.Min(a, p.Lo)), rh = rocks.Aggregate(new Vector3(-1e9f), (a, p) => Vector3.Max(a, p.Hi));
        Vector3 lo = rl - new Vector3(Around), hi = rh + new Vector3(Around);
        int nx = (int)((hi.X - lo.X) / S) + 1, ny = (int)((hi.Y - lo.Y) / S) + 1, nz = (int)((hi.Z - lo.Z) / S) + 1, dy = nx, dz = nx * ny;
        int[] near = [1, -1, dy, -dy, dz, -dz];
        var world = new bool[dz * nz];
        foreach (var p in game.Pieces) if (Gap(p.Lo, p.Hi, lo, hi) == 0) Fill(p, world);
        var plugged = (bool[])world.Clone();
        foreach (var r in rocks)   // solid: from the lowest to the highest surface in each column
        {
            var one = new bool[world.Length]; Fill(r, one);
            for (var o = 0; o < dz; o++)
            {
                int a = 0, b = nz - 1; while (a < nz && !one[o + a * dz]) a++; while (b > a && !one[o + b * dz]) b--;
                for (var z = a; z <= b; z++) plugged[o + z * dz] = true;
            }
        }
        // a player needs about 1 m: only cells with nothing in any of the cells around them
        var open = Clear(world); var now = Clear(plugged);
        var whole = Label(open, null); var parts = new List<List<int>>(); Label(now, parts);
        // the parts that were one space without the rocks, grown into the room the rocks take up: where two meet is the opening
        var split = parts.Where(p => p.Count * S * S * S >= Least).GroupBy(p => whole[p[0]]).Where(g => g.Count() > 1).SelectMany(g => g).ToList();
        var of = new int[world.Length]; var grow = new Queue<int>(); var meet = new Dictionary<(int, int), HashSet<int>>();
        for (var k = 0; k < split.Count; k++) foreach (var i in split[k]) { of[i] = k + 1; grow.Enqueue(i); }
        while (grow.TryDequeue(out var i))
            foreach (var d in near)
            {
                var j = i + d; if (!open[j]) continue;
                if (of[j] == 0) { of[j] = of[i]; grow.Enqueue(j); }
                else if (of[j] != of[i]) { var k = (Math.Min(of[i], of[j]), Math.Max(of[i], of[j])); if (!meet.TryGetValue(k, out var m)) meet[k] = m = []; m.Add(i); }
            }
        var cubes = new Dictionary<int, HashSet<(int, int, int)>>(); var plugs = new List<Plug>(); var R = (int)(2 / S);
        HashSet<(int, int, int)> Side(int k) => cubes.TryGetValue(k, out var c) ? c : cubes[k] = [.. split[k - 1].Select(i => Cube(At(i)))];
        foreach (var ((a, b), cells) in meet)
            while (cells.Count > 0)
            {
                var g = new List<int> { cells.First() }; cells.Remove(g[0]);
                for (var h = 0; h < g.Count; h++) for (var z = -R; z <= R; z++) for (var y = -R; y <= R; y++) for (var x = -R; x <= R; x++) if (cells.Remove(g[h] + x + y * dy + z * dz)) g.Add(g[h] + x + y * dy + z * dz);
                var ps = g.Select(At).ToList();
                // a cell is a place for a player's middle: the opening is a cell wider all round
                plugs.Add(new Plug(ps.Aggregate(Vector3.Zero, (p, q) => p + q / ps.Count), ps.Aggregate((p, q) => Vector3.Min(p, q)) - new Vector3(S * 1.5f), ps.Aggregate((p, q) => Vector3.Max(p, q)) + new Vector3(S * 1.5f), Side(a), Side(b)));
            }
        return plugs;

        Vector3 At(int i) => lo + new Vector3(i % nx + .5f, i / nx % ny + .5f, i / dz + .5f) * S;
        void Fill(Piece p, bool[] c)
        {
            var t = p.Corners();
            for (var i = 0; i < t.Length; i += 3)
            {
                Vector3 a = t[i], u = t[i + 1] - a, v = t[i + 2] - a;
                if (Gap(Vector3.Min(a, Vector3.Min(t[i + 1], t[i + 2])), Vector3.Max(a, Vector3.Max(t[i + 1], t[i + 2])), lo, hi) > 0) continue;
                var m = (int)(Math.Max(Math.Max(u.Length(), v.Length()), (u - v).Length()) / (S * .6f)) + 1;
                for (var j = 0; j <= m; j++) for (var k = 0; k <= m - j; k++)
                {
                    var q = (a + u * ((float)j / m) + v * ((float)k / m) - lo) / S;
                    if (q.X >= 0 && q.Y >= 0 && q.Z >= 0 && q.X < nx && q.Y < ny && q.Z < nz) c[(int)q.X + (int)q.Y * dy + (int)q.Z * dz] = true;
                }
            }
        }
        bool[] Clear(bool[] c)
        {
            var r = new bool[c.Length];
            for (var z = 1; z < nz - 1; z++) for (var y = 1; y < ny - 1; y++) for (var x = 1; x < nx - 1; x++)
            {
                var i = x + y * dy + z * dz; var ok = true;
                for (var b = -1; b <= 1 && ok; b++) for (var d = -1; d <= 1 && ok; d++) for (var e = -1; e <= 1; e++) if (c[i + e + d * dy + b * dz]) { ok = false; break; }
                r[i] = ok;
            }
            return r;
        }
        int[] Label(bool[] free, List<List<int>>? list)
        {
            var l = new int[free.Length]; var n = 0;
            for (var s = 0; s < free.Length; s++)
            {
                if (!free[s] || l[s] != 0) continue;
                var q = new List<int> { s }; l[s] = ++n;
                for (var h = 0; h < q.Count; h++) foreach (var d in near) { var j = q[h] + d; if (free[j] && l[j] == 0) { l[j] = n; q.Add(j); } }
                list?.Add(q);
            }
            return l;
        }
    }

    static (int, int, int) Cube(Vector3 v) => ((int)MathF.Floor(v.X / 2), (int)MathF.Floor(v.Y / 2), (int)MathF.Floor(v.Z / 2));

    // how much of a side of the plug (2 m cubes) is this cave
    static int Shared(Cave c, HashSet<(int X, int Y, int Z)> side) => side.Count(k => k.Z * 2 + 2 >= c.Bottom && k.Z * 2 <= c.Top && c.Plan.Contains((k.X, k.Y)));

    static Entrance Way(Plug p) => new(p.At, new Vector2(p.Hi.X - p.Lo.X, p.Hi.Y - p.Lo.Y).Length(), p.Hi.Z - p.Lo.Z, false, 0, 0) { Blast = true };

    static float Off(Entrance e, Plug p) => Vector3.Distance(e.At, Vector3.Clamp(e.At, p.Lo, p.Hi)) - MathF.Min(e.Width / 2, 6);

    /// <summary>Marks the entrances and passages that need explosives, and adds the caves the picker turned down only because
    /// the rocks are the way in.</summary>
    public static List<Cave> Mark(Game game, List<Cave> picked, List<Cave> found, List<Plug> plugs)
    {
        const int Enough = 12;   // cubes
        var all = new List<Cave>(picked); var known = picked.ToHashSet();
        foreach (var p in plugs)
        {
            if (all.Any(c => p.Sides.Any(s => Shared(c, s) >= Enough))) continue;
            // a side pocket behind a plug: closed, but for what the rocks fill
            var c = found.Where(c => c.Area >= 60 && c.Bottom >= -240 && c.Outlines.Count > 0 && p.Sides.Any(s => Shared(c, s) is var n && n >= Enough && n > s.Count * .6f) && c.Entrances.All(e => e.Roof || e.Size < .9f || Off(e, p) < Beside))
                .OrderByDescending(c => c.Area).FirstOrDefault();
            if (c != null) all.Add(c with { Entrances = [] });
        }
        // A cave the designers marked that has no way in at all, with a plug in the same cave volume close by: that's the way in
        // (in the Crater Lakes a cliff's outer skin crosses the passage between the two)
        foreach (var c in found.Where(c => c.Marked && c.Area >= 350 && c.Bottom >= -240 && c.Outlines.Count > 0 && !c.Entrances.Any(e => e.Size >= .9f)).OrderByDescending(c => c.Area))
        {
            if (all.Any(k => k.Plan.Count(c.Plan.Contains) > .2f * c.Plan.Count && k.Bottom < c.Top && c.Bottom < k.Top)) continue;
            var p = plugs.Where(p => p.At.Z > c.Bottom - 15 && p.At.Z < c.Top + 15 && game.Volumes.Any(v => Gap(v.Lo, v.Hi, p.Lo, p.Hi) < 10))
                .Select(p => (p, d: c.Plan.Min(q => Vector2.Distance(new(q.Item1 * 2 + 1, q.Item2 * 2 + 1), new(p.At.X, p.At.Y))))).OrderBy(p => p.d).FirstOrDefault();
            if (p.p == null || p.d > 20) continue;
            Console.Error.WriteLine($"SEALED {c.Name} {c.Area:F0} m2 z {c.Bottom:F0} {c.Top:F0} at {c.Outlines[0][0]} plug {p.p.At} {p.d:F0} m");
            // the bit of passage behind the rocks is the same cave
            var bit = all.FindIndex(k => k.Entrances.Count == 0 && p.p.Sides.Any(s => Shared(k, s) >= Enough));
            var whole = bit < 0 ? c : c with { Outlines = [.. c.Outlines, .. all[bit].Outlines], Plan = [.. c.Plan, .. all[bit].Plan], Area = c.Area + all[bit].Area, Top = MathF.Max(c.Top, all[bit].Top), Bottom = MathF.Min(c.Bottom, all[bit].Bottom) };
            if (bit >= 0) all.RemoveAt(bit);
            all.Add(whole with { Entrances = [] });
        }
        foreach (var p in plugs)
            for (var k = 0; k < all.Count; k++)
            {
                var c = all[k]; if (!p.Sides.Any(s => Shared(c, s) >= Enough)) continue;
                var at = c.Entrances.Where(e => Off(e, p) < Beside && Way(p).Width > .4f * e.Width).ToList();   // not a side passage of a wide open mouth
                if (at.Count > 0) all[k] = c with { Entrances = [.. c.Entrances.Select(e => at.Contains(e) ? e with { Blast = true } : e)] };
                else if (p.Sides.All(s => Shared(c, s) > s.Count / 2)) { if (c.Plugs.All(q => Vector3.Distance(q, p.At) > 10)) all[k] = c with { Plugs = [.. c.Plugs, p.At] }; }
                else all[k] = c with { Entrances = [.. c.Entrances, Way(p)] };
            }
        return [.. all.Where(c => c.Entrances.Count > 0)];
    }
}
