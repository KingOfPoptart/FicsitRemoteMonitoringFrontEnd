// Works out every cave in the world and the ways into it from your own copy of the game, and writes js/caves.js.
//
//   dotnet run -c Release -- "<Satisfactory install folder>"
//
// Needs the .NET 10 SDK and about 16 GB of free memory, and takes an hour or so. Finished areas are kept in obj/scan: run it again
// to carry on after stopping it, or start it in two windows to share the work (the last one to finish writes the file);
// delete the folder to start over after a game update.
using System.Globalization;
using System.Text;

if (args.Length < 1 || !File.Exists(Path.Combine(args[0], "CommunityResources", "FactoryGame.usmap")))
{
    Console.Error.WriteLine("Usage: dotnet run -c Release -- \"<Satisfactory install folder>\"   (the folder with CommunityResources in it)");
    return 1;
}
var here = AppContext.BaseDirectory;
while (!File.Exists(Path.Combine(here, "Caves.csproj"))) here = Path.GetDirectoryName(here) ?? throw new DirectoryNotFoundException("run this from tools/caves");
var found = new Finder(new Game(args[0])).Run(Path.Combine(here, "obj", "scan"));
var caves = Picker.Pick(found).OrderBy(c => c.Outlines[0][0].Y).ThenBy(c => c.Outlines[0][0].X).ToList();

static string N(float metres) => Math.Round(metres).ToString(CultureInfo.InvariantCulture);
static string Cm(float metres) => (Math.Round(metres * 10) * 10).ToString(CultureInfo.InvariantCulture);
static string M(float metres) => Math.Max(.5, Math.Round(metres * 2) / 2).ToString(CultureInfo.InvariantCulture);
var o = new StringBuilder("""
    // Caves and their entrances, computed from the game's own level files by tools/caves (see the README): not traced or
    // copied from any other map. Generated: run the tool again instead of editing this.
    // outlines: the ground covered, X/Y in Unreal cm, later loops are pillars in the first; entrances: position (cm), width
    // and height (m), roof = a hole you drop through; area m2, top / bottom m.
    "use strict";
    const CAVES = [

    """.ReplaceLineEndings("\n"));
foreach (var c in caves)
{
    o.Append($"{{area:{N(c.Area)},top:{N(c.Top)},bottom:{N(c.Bottom)},outlines:[");
    o.AppendJoin(',', c.Outlines.Select(l => "[" + string.Join(',', l.Select(p => $"[{Cm(p.X)},{Cm(p.Y)}]")) + "]"));
    o.Append("],entrances:[");
    o.AppendJoin(',', c.Entrances.Select(e => $"{{x:{Cm(e.At.X)},y:{Cm(e.At.Y)},z:{Cm(e.At.Z)},w:{M(e.Width)},h:{M(e.Height)}{(e.Roof ? ",roof:1" : "")}}}"));
    o.Append("]},\n");
}
o.Append("];\n");
File.WriteAllText(Path.Combine(here, "..", "..", "js", "caves.js"), o.ToString());
Console.WriteLine($"{caves.Count} caves with {caves.Sum(c => c.Entrances.Count)} entrances written to js/caves.js");
return 0;
