// Reads what the cave finder needs out of an installed copy of Satisfactory: the volumes the level designers put
// around each cave, the rocks / cave pieces that make the walls, and the landscape with the holes cut in it.
using System.Numerics;
using CUE4Parse.Compression;
using CUE4Parse.FileProvider;
using CUE4Parse.MappingsProvider.Usmap;
using CUE4Parse.UE4.Assets.Exports;
using CUE4Parse.UE4.Assets.Exports.Actor;
using CUE4Parse.UE4.Assets.Exports.Component;
using CUE4Parse.UE4.Assets.Exports.Component.Landscape;
using CUE4Parse.UE4.Assets.Exports.Component.SplineMesh;
using CUE4Parse.UE4.Assets.Exports.Component.StaticMesh;
using CUE4Parse.UE4.Assets.Exports.StaticMesh;
using CUE4Parse.UE4.Assets.Exports.Texture;
using CUE4Parse.UE4.Assets.Objects;
using CUE4Parse.UE4.Objects.Core.Math;
using CUE4Parse.UE4.Objects.PhysicsEngine;
using CUE4Parse.UE4.Objects.UObject;
using CUE4Parse.UE4.Versions;

/// <summary>Triangles in world space (metres), three corners each, facing out of the rock; Lo/Hi = bounds.
/// Closed = a complete rock with an inside (not a floor slab, a tunnel lining or landscape).</summary>
record Piece(string Name, Func<Vector3[]> Corners, Vector3 Lo, Vector3 Hi, bool Closed = false);
/// <summary>A convex part of a cave volume: inside = every plane's distance is below 0.</summary>
record Volume(string Name, List<Plane[]> Parts, Vector3 Lo, Vector3 Hi);

class Game
{
    public readonly List<Piece> Pieces = [];
    public readonly List<Volume> Volumes = [];
    public readonly List<Piece> Blastable = [];   // the cracked rocks a Nobelisk clears away; many of them plug a cave
    readonly Dictionary<string, (Vector3[] V, Vector3 Lo, Vector3 Hi, bool Closed)?> meshes = [];

    const string Levels = "FactoryGame/Content/FactoryGame/Map/GameLevel01/";
    static Vector3 V(FVector v) => new((float)v.X, (float)v.Y, (float)v.Z);
    static FVector F(Vector3 v) => new(v.X, v.Y, v.Z);

    // rock, cliff and cave meshes make cave walls; plants, crystals and light shafts don't
    static bool IsWall(string path) =>
        (path.Contains("/Environment/Rock/") || path.Contains("/Environment/Caves/Meshes/")) &&
        !new[] { "Ivy", "Grass", "Lantern", "Kelp", "Coral", "Plant", "Light", "Pebble", "Rubble", "Stala", "Sprinkler", "GasPillar" }
            .Any(x => path[(path.LastIndexOf('/') + 1)..].Replace("GrassFields", "").Contains(x, StringComparison.OrdinalIgnoreCase));

    public Game(string dir)
    {
        OodleHelper.Initialize(Path.Combine(AppContext.BaseDirectory, OodleHelper.OodleFileName));
        var p = new DefaultFileProvider(Path.Combine(dir, "FactoryGame", "Content", "Paks"), SearchOption.TopDirectoryOnly,
            new VersionContainer(EGame.GAME_UE5_6), StringComparer.OrdinalIgnoreCase);
        p.MappingsContainer = new MemoryMappings(Usmap.Repair(File.ReadAllBytes(Path.Combine(dir, "CommunityResources", "FactoryGame.usmap"))));
        p.Initialize(); p.Mount(); p.PostMount();
        var gate = new object();
        Parallel.ForEach(p.Files.Keys.Where(k => k.EndsWith(".umap") && k.StartsWith(Levels)), new ParallelOptions { MaxDegreeOfParallelism = 8 }, k =>
        {
            foreach (var e in p.LoadPackage(k).GetExports())
                switch (e)
                {
                    case ULandscapeComponent l: if (Land(l) is { } lp) lock (gate) Pieces.Add(lp); break;
                    case UInstancedStaticMeshComponent: break;   // foliage and distant stand-ins
                    case UStaticMeshComponent m when e.Outer?.Object?.Value.Class?.Name.Text != "WorldPartitionHLOD":
                        if (Mesh(m, gate) is { } mp) lock (gate) (mp.Name.Contains("DestructibleRock") ? Blastable : Pieces).Add(mp); break;
                    default: if (Cave(e) is { } v) lock (gate) Volumes.Add(v); break;
                }
        });
    }

    static FTransform World(USceneComponent c)
    {
        var t = c.GetRelativeTransform();
        for (var a = c.AttachParent?.Load<USceneComponent>(); a != null; a = a.AttachParent?.Load<USceneComponent>()) t *= a.GetRelativeTransform();
        return t;
    }

    static (Vector3, Vector3) Bounds(IEnumerable<Vector3> vs)
    {
        Vector3 lo = new(float.MaxValue), hi = new(float.MinValue);
        foreach (var v in vs) { lo = Vector3.Min(lo, v); hi = Vector3.Max(hi, v); }
        return (lo, hi);
    }

    // ---- the designers' cave volumes: cave atmosphere (fog/light) and cave reverb ----
    static Volume? Cave(UObject e)
    {
        var label = (e as AActor)?.ActorLabel ?? e.Name;
        if (e.ExportType == "FGAtmosphereVolume")
        {
            var biome = e.GetOrDefault<FPackageIndex>("mBiome")?.Load();
            var parent = biome?.GetOrDefault<FPackageIndex>("BaseBiome")?.Name ?? "";
            if (!parent.Contains("Cave") && !label.Contains("Cave", StringComparison.OrdinalIgnoreCase)) return null;
        }
        else if (e.ExportType == "FGAmbientVolume")
        {
            var s = e.GetOrDefault<FPackageIndex>("mAmbientSettings")?.Name ?? "";
            if (!s.StartsWith("AS_Cave") && !s.StartsWith("AmbientSettings_Caves_Small") && !s.StartsWith("AmbientSettings_Caves_Medium") && !s.StartsWith("AmbientSettings_Caves_Large")) return null;
        }
        else return null;
        var brush = e.GetOrDefault<FPackageIndex>("BrushComponent")?.Load<USceneComponent>();
        var geom = brush?.GetOrDefault<FPackageIndex>("BrushBodySetup")?.Load()?.GetOrDefault<FStructFallback>("AggGeom");
        if (geom == null) return null;
        var t = World(brush!);
        var parts = new List<Plane[]>(); var all = new List<Vector3>();
        foreach (var c in geom.GetOrDefault<FStructFallback[]>("ConvexElems", []).Select(f => new FKConvexElem(f)))
        {
            var vs = c.VertexData.Select(x => V(t.TransformPosition(x)) / 100).ToArray();
            if (vs.Length < 4) continue;
            var mid = vs.Aggregate(Vector3.Zero, (a, b) => a + b) / vs.Length;
            var planes = new List<Plane>();
            for (var i = 0; i + 2 < c.IndexData.Length; i += 3)
            {
                var (a, b, d) = (vs[c.IndexData[i]], vs[c.IndexData[i + 1]], vs[c.IndexData[i + 2]]);
                var n = Vector3.Cross(b - a, d - a);
                if (n.Length() < 1e-3f) continue;
                n = Vector3.Normalize(n); var w = -Vector3.Dot(n, a);
                if (Vector3.Dot(n, mid) + w > 0) { n = -n; w = -w; }
                planes.Add(new Plane(n, w));
            }
            var (l, h) = Bounds(vs);
            if ((h - l).Length() > 1500) continue;   // one volume in the game has a stray corner 48 km up
            parts.Add([.. planes]); all.AddRange(vs);
        }
        if (parts.Count == 0) return null;
        var (lo, hi) = Bounds(all);
        return new Volume(label, parts, lo, hi);
    }

    // ---- rocks and cave pieces ----
    Piece? Mesh(UStaticMeshComponent c, object gate)
    {
        var index = c.GetStaticMesh();
        for (UObject? t = c; (index == null || index.IsNull) && (t = t.Template?.Load()) != null;) index = t.GetOrDefault<FPackageIndex>("StaticMesh");
        var path = index?.ResolvedObject?.GetPathName() ?? "";
        if (!IsWall(path)) return null;
        (Vector3[] V, Vector3 Lo, Vector3 Hi, bool Closed)? mesh;
        lock (meshes) if (!meshes.TryGetValue(path, out mesh)) meshes[path] = mesh = Load(index!.Load<UStaticMesh>());
        if (mesh is not { } m) return null;
        var world = World(c); var flip = world.GetDeterminant() < 0;
        Func<Vector3, Vector3> to = v => V(world.TransformPosition(F(v))) / 100;
        if (c is USplineMeshComponent s) { var bend = Bend(s, m.Lo, m.Hi); var place = to; to = v => place(bend(v)); }
        var corners = from x in new[] { 0f, .25f, .5f, .75f, 1f } from y in new[] { 0f, 1f } from z in new[] { 0f, 1f } select to(m.Lo + (m.Hi - m.Lo) * new Vector3(x, y, z));
        var (lo, hi) = Bounds(corners);
        if (c is USplineMeshComponent) { lo -= new Vector3(5); hi += new Vector3(5); }
        return new Piece(path.Split('.').Last(), () =>
        {
            var o = new Vector3[m.V.Length];
            for (var i = 0; i < o.Length; i++) o[i] = to(m.V[i]);
            if (flip) for (var i = 0; i < o.Length; i += 3) (o[i + 1], o[i + 2]) = (o[i + 2], o[i + 1]);
            return o;
        }, lo, hi, m.Closed && c is not USplineMeshComponent && !path.Contains("CaveFloor"));
    }

    static (Vector3[], Vector3, Vector3, bool)? Load(UStaticMesh? mesh)
    {
        var lod = mesh?.RenderData?.LODs?.FirstOrDefault(l => l.PositionVertexBuffer != null && l.IndexBuffer != null);   // what the player bumps into
        if (lod == null) return null;
        var verts = lod.PositionVertexBuffer!.Verts; var ix = lod.IndexBuffer!;
        var n = ix.Length / 3 * 3;
        var o = new Vector3[n];
        // Unreal is left-handed with clockwise fronts: swap two corners so (b-a)x(c-a) points out of the rock
        for (var i = 0; i < n; i += 3) { o[i] = V(verts[(int)ix[i]]); o[i + 1] = V(verts[(int)ix[i + 2]]); o[i + 2] = V(verts[(int)ix[i + 1]]); }
        var (lo, hi) = Bounds(o);
        // closed: in every direction as much surface faces one way as the other, and the faces point outwards
        Vector3 sum = default; float total = 0, volume = 0;
        for (var i = 0; i < n; i += 3) { var f = Vector3.Cross(o[i + 1] - o[i], o[i + 2] - o[i]); sum += f; total += f.Length(); volume += Vector3.Dot(o[i] - lo, f); }
        return (o, lo, hi, sum.Length() < total * .002f && volume > 0);
    }

    // a mesh bent along a spline (the BP_CaveFloor tunnels), as the engine's CalcSliceTransform does it
    static Func<Vector3, Vector3> Bend(USplineMeshComponent s, Vector3 lo, Vector3 hi)
    {
        var q = s.SplineParams; var up = V(s.SplineUpDir);
        Vector3 p0 = V(q.StartPos), t0 = V(q.StartTangent), p1 = V(q.EndPos), t1 = V(q.EndTangent);
        Vector2 s0 = new((float)q.StartScale.X, (float)q.StartScale.Y), s1 = new((float)q.EndScale.X, (float)q.EndScale.Y);
        Vector2 o0 = new((float)q.StartOffset.X, (float)q.StartOffset.Y), o1 = new((float)q.EndOffset.X, (float)q.EndOffset.Y);
        var axis = (int)s.ForwardAxis;
        return v =>
        {
            var a = (v[axis] - lo[axis]) / (hi[axis] - lo[axis]);
            float a2 = a * a, a3 = a2 * a;
            var pos = (2 * a3 - 3 * a2 + 1) * p0 + (a3 - 2 * a2 + a) * t0 + (a3 - a2) * t1 + (-2 * a3 + 3 * a2) * p1;
            var dir = Vector3.Normalize((6 * a2 - 6 * a) * p0 + (3 * a2 - 4 * a + 1) * t0 + (3 * a2 - 2 * a) * t1 + (-6 * a2 + 6 * a) * p1);
            var h = s.GetOrDefault("bSmoothInterpRollScale", false) ? a2 * (3 - 2 * a) : a;
            var roll = q.StartRoll + (q.EndRoll - q.StartRoll) * h;
            var sc = Vector2.Lerp(s0, s1, h); var of = Vector2.Lerp(o0, o1, h);
            var x0 = Vector3.Normalize(Vector3.Cross(up, dir)); var y0 = Vector3.Normalize(Vector3.Cross(dir, x0));
            var (sn, cs) = MathF.SinCos(roll);
            var x1 = cs * x0 - sn * y0; var y1 = cs * y0 + sn * x0;
            pos += of.X * x1 + of.Y * y1;
            return axis switch
            {
                0 => pos + v.Y * sc.X * x1 + v.Z * sc.Y * y1,
                1 => pos + v.Z * sc.X * x1 + v.X * sc.Y * y1,
                _ => pos + v.X * sc.X * x1 + v.Y * sc.Y * y1,
            };
        };
    }

    // ---- landscape, minus the quads made invisible (the holes caves are entered through) ----
    static Piece? Land(ULandscapeComponent c)
    {
        var tex = c.GetOrDefault<FPackageIndex>("HeightmapTexture")?.Load<UTexture2D>();
        var mip = tex?.GetMip(0); var data = mip?.BulkData?.Data;
        if (data == null) { Console.Error.WriteLine($"no heights: {c.Outer?.Name}.{c.Name}"); return null; }
        int n = c.ComponentSizeQuads + 1, ox = (int)MathF.Round(mip!.SizeX * (float)c.HeightmapScaleBias.Z), oy = (int)MathF.Round(mip.SizeY * (float)c.HeightmapScaleBias.W);
        var t = World(c); var vs = new Vector3[n * n];
        for (var y = 0; y < n; y++) for (var x = 0; x < n; x++)
        {
            var k = (x + ox + (y + oy) * mip.SizeX) * 4;   // BGRA: height = R*256+G
            vs[x + y * n] = V(t.TransformPosition(new FVector(x, y, ((data[k + 2] << 8 | data[k + 1]) - 32768) / 128f))) / 100;
        }
        byte[]? vis = null; int vw = 0, vx = 0, vy = 0, vc = 0;
        var layer = Array.Find(c.WeightmapLayerAllocations, a => a.LayerInfo.Name.Contains("Visibility"));
        if (layer != null)
        {
            var wm = c.WeightmapTextures.Value[layer.WeightmapTextureIndex].GetMip(0)!;
            vis = wm.BulkData!.Data; vw = wm.SizeX;
            vx = (int)(wm.SizeX * (float)c.WeightmapScaleBias.Z); vy = (int)(wm.SizeY * (float)c.WeightmapScaleBias.W);
            vc = new[] { 2, 1, 0, 3 }[layer.WeightmapTextureChannel];
        }
        var (lo, hi) = Bounds(vs);
        return new Piece("Landscape", () =>
        {
            var o = new List<Vector3>(n * n * 6);
            for (var y = 0; y < n - 1; y++) for (var x = 0; x < n - 1; x++)
            {
                if (vis != null && vis[(x + vx + (y + vy) * vw) * 4 + vc] >= 170) continue;   // LANDSCAPE_VISIBILITY_THRESHOLD = 2/3
                Vector3 a = vs[x + y * n], b = vs[x + 1 + y * n], d = vs[x + (y + 1) * n], e = vs[x + 1 + (y + 1) * n];
                o.AddRange([a, b, e, a, e, d]);
            }
            return [.. o];
        }, lo, hi);
    }
}

class MemoryMappings : UsmapTypeMappingsProvider
{
    readonly byte[] usmap;
    public MemoryMappings(byte[] usmap) { this.usmap = usmap; Load(usmap); }
    public override void Reload() => Load(usmap);
}

static class Usmap
{
    /// <summary>The game's own FactoryGame.usmap leaves out what an Optional property holds, which CUE4Parse expects:
    /// put a placeholder there (none of the cave data uses Optionals).</summary>
    public static byte[] Repair(byte[] d)
    {
        using var r = new BinaryReader(new MemoryStream(d));
        void Skip(long n) => r.BaseStream.Seek(n, SeekOrigin.Current);
        if (r.ReadUInt16() != 0x30C4 || r.ReadByte() != 1 || r.ReadInt32() != 1) return d;   // another layout: use it as it is
        r.ReadInt64(); Skip(r.ReadInt32() * 20L + 4);
        if (r.ReadByte() != 0) return d;
        r.ReadInt64();
        var start = (int)r.BaseStream.Position; var at = new List<int>();
        for (var n = r.ReadInt32(); n > 0; n--) Skip(r.ReadByte());
        for (var n = r.ReadInt32(); n > 0; n--) { r.ReadInt32(); Skip(r.ReadByte() * 4); }
        void Type()
        {
            switch (r.ReadByte())
            {
                case 26: Type(); r.ReadInt32(); break;   // enum
                case 9: r.ReadInt32(); break;            // struct
                case 8: case 25: Type(); break;          // array, set
                case 24: Type(); Type(); break;          // map
                case 28: at.Add((int)r.BaseStream.Position); break;
            }
        }
        for (var n = r.ReadInt32(); n > 0; n--)
        {
            r.ReadInt64(); r.ReadUInt16();
            for (var k = r.ReadUInt16(); k > 0; k--) { Skip(7); Type(); }
        }
        var o = new MemoryStream(); var size = d.Length - start + at.Count; var from = start;
        o.Write(d, 0, start - 8); o.Write(BitConverter.GetBytes(size)); o.Write(BitConverter.GetBytes(size));
        foreach (var p in at) { o.Write(d, from, p - from); o.WriteByte(1); from = p; }
        o.Write(d, from, d.Length - from);
        return o.ToArray();
    }
}
