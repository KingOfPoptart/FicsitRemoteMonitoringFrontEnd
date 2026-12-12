// Cell masks to simplified polygons.
using System.Numerics;

static class Outline
{
    public static List<List<Vector2>> Trace(HashSet<(int X, int Y)> mask, Vector3 lo, float s)
    {
        // directed cell edges with the mask on the left; chained into loops
        var next = new Dictionary<(int, int), List<(int, int)>>();
        void Edge(int ax, int ay, int bx, int by) { if (!next.TryGetValue((ax, ay), out var l)) next[(ax, ay)] = l = []; l.Add((bx, by)); }
        foreach (var (x, y) in mask)
        {
            if (!mask.Contains((x, y - 1))) Edge(x, y, x + 1, y);
            if (!mask.Contains((x + 1, y))) Edge(x + 1, y, x + 1, y + 1);
            if (!mask.Contains((x, y + 1))) Edge(x + 1, y + 1, x, y + 1);
            if (!mask.Contains((x - 1, y))) Edge(x, y + 1, x, y);
        }
        var loops = new List<List<Vector2>>();
        while (next.Count > 0)
        {
            var at = next.Keys.First(); var loop = new List<Vector2>();
            while (next.TryGetValue(at, out var l))
            {
                loop.Add(new Vector2(lo.X + at.Item1 * s, lo.Y + at.Item2 * s));
                var to = l[^1]; l.RemoveAt(l.Count - 1); if (l.Count == 0) next.Remove(at);
                at = to;
            }
            var area = 0f; for (var i = 0; i < loop.Count; i++) { var (a, b) = (loop[i], loop[(i + 1) % loop.Count]); area += (a.X - loop[0].X) * (b.Y - loop[0].Y) - (b.X - loop[0].X) * (a.Y - loop[0].Y); }
            if (Math.Abs(area / 2) < 40) continue;   // specks, and pillars too small to see on the map
            var half = loop.Count / 2;
            var p = Simplify(loop.GetRange(0, half + 1), 1.5f); p.RemoveAt(p.Count - 1);
            p.AddRange(Simplify([.. loop.GetRange(half, loop.Count - half), loop[0]], 1.5f)); p.RemoveAt(p.Count - 1);
            if (p.Count >= 3) loops.Add(p);
        }
        return loops;
    }

    static List<Vector2> Simplify(List<Vector2> p, float eps)   // Douglas-Peucker
    {
        if (p.Count < 3) return p;
        Vector2 a = p[0], d = p[^1] - a; var len = d.Length(); int far = 0; var most = 0f;
        for (var i = 1; i < p.Count - 1; i++)
        {
            var v = p[i] - a; var dist = len < 1e-4f ? v.Length() : Math.Abs(v.X * d.Y - v.Y * d.X) / len;
            if (dist > most) { most = dist; far = i; }
        }
        if (most <= eps) return [a, p[^1]];
        var l = Simplify(p.GetRange(0, far + 1), eps); l.RemoveAt(l.Count - 1); l.AddRange(Simplify(p.GetRange(far, p.Count - far), eps));
        return l;
    }
}
