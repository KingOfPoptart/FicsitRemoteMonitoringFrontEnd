// The scan finds every covered pocket there is. This keeps the ones a player would call a cave, once each.
using System.Numerics;

static class Picker
{
    const float Seen = .9f;       // m2: anything smaller isn't a way in
    const float Hole = 2;         // m2: the smallest hole in a roof worth a mark
    const float Beside = 15;      // m: openings this close together are one entrance

    public static List<Cave> Pick(List<Cave> found)
    {
        var kept = new List<Cave>();
        // the designers' own caves first, then the ones that fit whole in their square of the map
        foreach (var c in found.Where(Keep).OrderBy(c => !c.Marked).ThenBy(c => c.Cut).ThenByDescending(c => c.Area))
            if (!kept.Any(k => Same(c, k))) kept.Add(c);
        return [.. kept.Select(c => c with { Entrances = Merge(c.Entrances) })];
    }

    // A cave has a way in on foot (not just a hole overhead) and goes well past it. Where the designers didn't mark one it
    // also has to be bigger, lower and more closed in than the space under an overhang.
    static bool Keep(Cave c)
    {
        if (c.Outlines.Count == 0 || c.Bottom < -240 || !c.Entrances.Any(e => !e.Roof && e.Size >= Seen)) return false;   // -240: the drop off the edge of the map
        return c.Marked ? c.Depth >= 30 && c.Area >= 110
            : c.Depth >= 43 && c.Area >= 350 && c.Volume / c.Area <= 40 && c.Entrances.Sum(e => e.Size) / c.Area <= (c.Area < 1200 ? 2.2f : 1.3f);   // a small cave is mostly mouth
    }

    // Found twice, from neighbouring squares or groups: the same ground and the same entrance, or the same space altogether
    static bool Same(Cave a, Cave b)
    {
        if (a.Bottom > b.Top || a.Top < b.Bottom) return false;
        var both = a.Plan.Count(b.Plan.Contains);
        if (both == 0) return false;
        if (both > .2f * Math.Min(a.Plan.Count, b.Plan.Count) && a.Entrances.Any(e => e.Size >= Seen && b.Entrances.Any(f => f.Size >= Seen &&
            Math.Abs(e.At.X - f.At.X) < 15 && Math.Abs(e.At.Y - f.At.Y) < 15 && Math.Abs(e.At.Z - f.At.Z) < 10))) return true;
        return both > .6f * a.Plan.Count && Math.Abs(a.Bottom - b.Bottom) < 12 && Math.Abs(a.Top - b.Top) < 12;
    }

    static List<Entrance> Merge(List<Entrance> all)
    {
        var kept = new List<Entrance>();
        foreach (var e in all.Where(e => e.Size >= (e.Roof ? Hole : Seen)).OrderBy(e => e.Roof).ThenByDescending(e => e.Size))
            if (!kept.Any(k => Vector3.Distance(e.At, k.At) < Beside + k.Width / 2)) kept.Add(e);
        return kept;
    }
}
