package main

// fetch-assets: the assets the monitor needs but that aren't checked in (game art isn't ours to redistribute):
//   - map-tiles/            map background tile pyramids from Satisfactory Interactive Map and Satisfactory Calculator
//                           (see maptiles.go; tiles not downloaded are loaded from their source by the browser instead)
//   - img/*.png             vehicle pictures, downloaded from the Satisfactory wiki (satisfactory.wiki.gg)
//   - img/icons/<name>.png  item and building icons for the Production and Power tabs (also from the wiki)
//   - wiki-images.json      each picture's wiki URL, so the server can redirect to the wiki for ones not downloaded
//                           (written on every run, --skip-images included)
// Pictures are shrunk on the way in (vehicles 96 px, icons 64 px).
//
// generate-items: items.json (every item in the game, solid or fluid) from the game's own data file
// (<game>/CommunityResources/Docs/en-US.json). Each item has its name, kind (solid/fluid), class and, for fuels,
// "energy": MJ per item (per m³ for fluids), which the Production tab uses to work out how fast generators burn fuel.

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	_ "image/gif"
	_ "image/jpeg"
)

const wikiAPI = "https://satisfactory.wiki.gg/api.php"
const assetUA = "FicsitRemoteMonitoringFrontEnd/1.0 (asset fetch)"

// monitor image name -> wiki file name
var vehicleImages = map[string]string{
	"factory-cart": "Factory Cart.png", "golden-factory-cart": "Golden Factory Cart.png", "tractor": "Tractor.png",
	"truck": "Truck.png", "fluid-truck": "Fluid Truck.png", "explorer": "Explorer.png",
	"cyber-wagon": "Cyber Wagon.png", "train": "Electric Locomotive.png", "drone": "Drone.png",
}

// buildings shown with an icon on the Production and Power tabs (every item in items.json gets one too)
var iconBuildings = []string{
	"Smelter", "Foundry", "Constructor", "Assembler", "Manufacturer", "Refinery", "Packager", "Blender",
	"Particle Accelerator", "Converter", "Quantum Encoder", "Miner Mk.1", "Miner Mk.2", "Miner Mk.3", "Water Extractor",
	"Oil Extractor", "Resource Well Pressurizer", "Resource Well Extractor", "Biomass Burner", "Coal-Powered Generator",
	"Fuel-Powered Generator", "Geothermal Generator", "Nuclear Power Plant", "Alien Power Augmenter", "Power Storage",
	"AWESOME Sink", "AWESOME Shop", "Storage Container", "Industrial Storage Container", "Personal Storage Box",
	"Pipeline Pump Mk.1", "Pipeline Pump Mk.2", "Valve", "Pipeline Junction", "Pipeline T-Junction", "Fluid Buffer",
	"Industrial Fluid Buffer", "Truck Station", "Train Station", "Freight Platform", "Fluid Freight Platform",
	"Empty Platform", "Drone Port", "Dimensional Depot Uploader", "Space Elevator", "The HUB", "Radar Tower",
	"Hypertube Entrance", "Craft Bench", "Equipment Workshop", "Lookout Tower", "Blueprint Designer",
	"Power Switch", "Priority Power Switch",
	"Medical Storage Box", "Hazard Storage Box",
	"Geyser", // resource node type (geothermal), listed with the ores on the Progression tab
}

// things a player can carry that items.json doesn't list (Inventory tab)
var iconExtra = []string{"FICSIT Coupon", "Hard Drive"}

// build-gun recipes shown in milestone tooltips that are not item descriptors
var iconMilestones = []string{
	"Block Signal", "Blueprint Designer Mk.1", "Blueprint Designer Mk.2", "Blueprint Designer Mk.3",
	"Buffer Stop", "Conveyor Belt Mk.1", "Conveyor Belt Mk.2", "Conveyor Belt Mk.3", "Conveyor Belt Mk.4",
	"Conveyor Belt Mk.5", "Conveyor Belt Mk.6", "Conveyor Lift Mk.1", "Conveyor Lift Mk.2", "Conveyor Lift Mk.3",
	"Conveyor Lift Mk.4", "Conveyor Lift Mk.5", "Conveyor Lift Mk.6", "Conveyor Merger", "Conveyor Splitter",
	"Conveyor Pole", "Drone", "Electric Locomotive", "Empty Platform With Catwalk", "Fluid Truck", "Fluid Truck Station",
	"Freight Car", "Hypertube", "Hypertube Branch", "Hypertube Junction", "Hypertube Support", "Jump Pad",
	"MAM", "Main Portal", "Path Signal", "Pipeline Mk.1", "Pipeline Mk.2", "Pipeline Support",
	"Power Line", "Power Pole Mk.1", "Power Tower", "Power Tower Platform", "Railway", "Satellite Portal", "Stackable Conveyor Pole",
	"Stackable Hypertube Support", "Stackable Pipeline Support", "Tractor", "Tractor Vehicle Path",
	"Truck", "Truck Vehicle Path", "U-Jelly Landing Pad", "Universal Vehicle Path",
}

func iconMilestoneAliases() map[string]string {
	m := map[string]string{}
	for _, k := range []struct {
		kind    string
		heights []int
	}{{"Basic Wall", []int{1, 4}}, {"Foundation", []int{1, 2, 4}}, {"Ramp", []int{1, 2, 4}}} {
		for _, h := range k.heights {
			m[fmt.Sprintf("%s (%d m)", k.kind, h)] = fmt.Sprintf("%s %dm (FICSIT).png", k.kind, h)
		}
	}
	return m
}

var slugRe = regexp.MustCompile(`[^a-z0-9]+`)

// iconSlug: the same rule as the page's iconSlug()
func iconSlug(name string) string {
	return strings.Trim(slugRe.ReplaceAllString(strings.ToLower(name), "-"), "-")
}

var httpAssets = &http.Client{Timeout: 60 * time.Second}

func get(u string) ([]byte, error) {
	req, _ := http.NewRequest("GET", u, nil)
	req.Header.Set("User-Agent", assetUA)
	resp, err := httpAssets.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("%s: HTTP %d", u, resp.StatusCode)
	}
	return io.ReadAll(resp.Body)
}

// wikiURLs: wiki file name -> download URL (50 titles per API call)
func wikiURLs(files []string) (map[string]string, error) {
	urls := map[string]string{}
	for k := 0; k < len(files); k += 50 {
		batch := files[k:min(k+50, len(files))]
		titles := make([]string, len(batch))
		for i, f := range batch {
			titles[i] = "File:" + f
		}
		q := url.Values{"action": {"query"}, "titles": {strings.Join(titles, "|")}, "prop": {"imageinfo"}, "iiprop": {"url"}, "format": {"json"}}
		raw, err := get(wikiAPI + "?" + q.Encode())
		if err != nil {
			return nil, err
		}
		var res struct {
			Query struct {
				Normalized []struct{ From, To string }
				Pages      map[string]struct {
					Title     string
					Imageinfo []struct{ URL string }
				}
			}
		}
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, err
		}
		asked := map[string]string{} // the wiki's spelling of a title -> the one asked for
		for _, n := range res.Query.Normalized {
			asked[n.To] = n.From
		}
		for _, p := range res.Query.Pages {
			if len(p.Imageinfo) == 0 {
				continue
			}
			urls[strings.TrimPrefix(p.Title, "File:")] = p.Imageinfo[0].URL
			if from, ok := asked[p.Title]; ok {
				urls[strings.TrimPrefix(from, "File:")] = p.Imageinfo[0].URL
			}
		}
	}
	return urls, nil
}

// shrink: the picture scaled down (area average) to fit size x size; never scaled up.
func shrink(src image.Image, size int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= size && h <= size {
		return src
	}
	scale := float64(size) / float64(max(w, h))
	nw, nh := max(1, int(math.Round(float64(w)*scale))), max(1, int(math.Round(float64(h)*scale)))
	in := image.NewNRGBA(b)
	draw.Draw(in, b, src, b.Min, draw.Src)
	out := image.NewNRGBA(image.Rect(0, 0, nw, nh))
	fx, fy := float64(w)/float64(nw), float64(h)/float64(nh)
	for y := 0; y < nh; y++ {
		y0, y1 := float64(y)*fy, float64(y+1)*fy
		for x := 0; x < nw; x++ {
			x0, x1 := float64(x)*fx, float64(x+1)*fx
			var r, g, bl, a, wsum float64
			for sy := int(y0); sy < int(math.Ceil(y1)) && sy < h; sy++ {
				wy := math.Min(y1, float64(sy+1)) - math.Max(y0, float64(sy))
				for sx := int(x0); sx < int(math.Ceil(x1)) && sx < w; sx++ {
					wx := math.Min(x1, float64(sx+1)) - math.Max(x0, float64(sx))
					c := in.NRGBAAt(b.Min.X+sx, b.Min.Y+sy)
					wt := wx * wy
					aw := wt * float64(c.A) // premultiplied, so transparent pixels don't bleed their colour
					r += float64(c.R) * aw
					g += float64(c.G) * aw
					bl += float64(c.B) * aw
					a += aw
					wsum += wt
				}
			}
			var c color.NRGBA
			if a > 0 {
				c = color.NRGBA{uint8(math.Round(r / a)), uint8(math.Round(g / a)), uint8(math.Round(bl / a)), uint8(math.Round(a / wsum))}
			}
			out.SetNRGBA(x, y, c)
		}
	}
	return out
}

// download: wanted = {output path: wiki file name}
func downloadPictures(wanted map[string]string, size int, label string) error {
	set := map[string]bool{}
	for _, f := range wanted {
		set[f] = true
	}
	files := make([]string, 0, len(set))
	for f := range set {
		files = append(files, f)
	}
	sort.Strings(files)
	urls, err := wikiURLs(files)
	if err != nil {
		return err
	}
	outs := make([]string, 0, len(wanted))
	for o := range wanted {
		outs = append(outs, o)
	}
	sort.Strings(outs)
	got := 0
	var missing []string
	for _, out := range outs {
		u, ok := urls[wanted[out]]
		if !ok {
			missing = append(missing, wanted[out])
			continue
		}
		data, err := get(u)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
			return err
		}
		if img, _, err := image.Decode(bytes.NewReader(data)); err == nil {
			var buf bytes.Buffer
			if (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&buf, shrink(img, size)) == nil {
				data = buf.Bytes()
			}
		}
		if err := os.WriteFile(out, data, 0o644); err != nil {
			return err
		}
		got++
	}
	msg := fmt.Sprintf("%s: %d downloaded", label, got)
	if len(missing) > 0 {
		sort.Strings(missing)
		msg += ", not on the wiki: " + strings.Join(missing, ", ")
	}
	fmt.Println(msg)
	return nil
}

func iconFiles() (map[string]string, error) {
	raw, err := os.ReadFile(filepath.Join(root, "items.json"))
	if err != nil {
		return nil, err
	}
	var list []Item
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	icons := map[string]string{}
	var names []string
	for _, i := range list {
		names = append(names, i.Name)
	}
	names = append(append(append(names, iconBuildings...), iconExtra...), iconMilestones...)
	for _, n := range names {
		icons[iconSlug(n)+".png"] = n + ".png"
	}
	for n, f := range iconMilestoneAliases() {
		icons[iconSlug(n)+".png"] = f
	}
	return icons, nil
}

// ---- map tiles ---------------------------------------------------------------------------------------------------

const tileAttempts, tileWorkers = 5, 4

var retryableHTTP = map[int]bool{408: true, 425: true, 429: true, 500: true, 502: true, 503: true, 504: true}

// readTile: a tile from its source, retried with backoff (or the server's Retry-After) on network errors, busy or
// failing servers and anything that isn't a whole WebP.
func readTile(u, label string) ([]byte, error) {
	var lastErr error
	for attempt := 1; attempt <= tileAttempts; attempt++ {
		retryAfter := ""
		req, _ := http.NewRequest("GET", u, nil)
		req.Header.Set("User-Agent", assetUA)
		resp, err := httpAssets.Do(req)
		if err == nil {
			data, rerr := io.ReadAll(resp.Body)
			resp.Body.Close()
			switch {
			case resp.StatusCode/100 != 2 && !retryableHTTP[resp.StatusCode]:
				return nil, fmt.Errorf("could not download %s: HTTP %d", label, resp.StatusCode)
			case resp.StatusCode/100 != 2:
				err, retryAfter = fmt.Errorf("HTTP %d", resp.StatusCode), resp.Header.Get("Retry-After")
			case rerr != nil:
				err = rerr
			case !validWebp(data):
				err = fmt.Errorf("response failed validation")
			default:
				return data, nil
			}
		}
		lastErr = err
		if attempt == tileAttempts {
			break
		}
		delay := min(30, float64(int(1)<<(attempt-1))) + rand.Float64()*0.5
		if s, perr := strconv.ParseFloat(retryAfter, 64); perr == nil {
			delay = min(60, max(0, s))
		}
		fmt.Printf("%s: %v; retrying in %.1fs (%d/%d)\n", label, err, delay, attempt+1, tileAttempts)
		time.Sleep(time.Duration(delay * float64(time.Second)))
	}
	return nil, fmt.Errorf("could not download %s after %d attempts: %v", label, tileAttempts, lastErr)
}

func downloadMapTile(texture string, z, x, y int) error {
	u := tileURL(texture, z, x, y)
	if u == "" {
		return fmt.Errorf("invalid map tile: %s/%d/%d/%d", texture, z, y, x)
	}
	out := mapTileFile(texture, z, x, y)
	if validMapTile(out) {
		return nil
	}
	data, err := readTile(u, fmt.Sprintf("%s map tile %d/%d/%d", texture, z, y, x))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(out+".tmp", data, 0o644); err != nil {
		return err
	}
	return os.Rename(out+".tmp", out)
}

// fetchMapTiles downloads every background's tiles (zoom 1-6) to map-tiles/, picking up where an earlier run stopped.
func fetchMapTiles() error {
	type tile struct {
		texture string
		z, x, y int
	}
	var missing []tile
	total, cached := 0, 0
	for _, texture := range mapTextures {
		for z := 1; z <= 6; z++ {
			ylo, yhi := tileRange(texture, z, false)
			xlo, xhi := tileRange(texture, z, true)
			for y := ylo; y < yhi; y++ {
				for x := xlo; x < xhi; x++ {
					total++
					if validMapTile(mapTileFile(texture, z, x, y)) {
						cached++
					} else {
						missing = append(missing, tile{texture, z, x, y})
					}
				}
			}
		}
	}
	if len(missing) == 0 {
		fmt.Printf("map tiles: %d/%d already downloaded\n", cached, total)
		return nil
	}
	if cached > 0 {
		fmt.Printf("map tiles: resuming with %d/%d already downloaded\n", cached, total)
	}
	jobs := make(chan tile)
	var mu sync.Mutex
	var firstErr error
	done := 0
	var wg sync.WaitGroup
	for range tileWorkers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for t := range jobs {
				err := downloadMapTile(t.texture, t.z, t.x, t.y)
				mu.Lock()
				if err != nil && firstErr == nil {
					firstErr = err
				}
				done++
				if done%100 == 0 {
					fmt.Printf("map tiles: %d/%d downloaded\n", cached+done, total)
				}
				mu.Unlock()
			}
		}()
	}
	for _, t := range missing {
		mu.Lock()
		failed := firstErr != nil
		mu.Unlock()
		if failed {
			break
		}
		jobs <- t
	}
	close(jobs)
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	fmt.Printf("map tiles: %d/%d downloaded\n", cached+len(missing), total)
	return nil
}

// imageFiles: every picture the page asks for (/img/<vehicle>.png, /img/icons/<name>.png) -> its wiki file name
func imageFiles() (map[string]string, error) {
	images := map[string]string{}
	for name, f := range vehicleImages {
		images["/img/"+name+".png"] = f
	}
	icons, err := iconFiles()
	if err != nil {
		return nil, err
	}
	for name, f := range icons {
		images["/img/icons/"+name] = f
	}
	return images, nil
}

// wikiIndex: image path -> wiki URL, for the files the wiki has. Every URL must be a plain https link into
// satisfactory.wiki.gg/images/, since the server redirects browsers to it.
func wikiIndex(images, urls map[string]string) (map[string]string, error) {
	var missing []string
	seen := map[string]bool{}
	index := map[string]string{}
	for p, f := range images {
		u, ok := urls[f]
		if !ok {
			if !seen[f] {
				missing = append(missing, f)
				seen[f] = true
			}
			continue
		}
		pu, err := url.Parse(u)
		bad := err != nil || pu.Scheme != "https" || pu.Host != "satisfactory.wiki.gg" || !strings.HasPrefix(pu.Path, "/images/")
		for _, c := range u {
			bad = bad || c < 32 || c >= 127
		}
		if bad {
			return nil, fmt.Errorf("unexpected wiki image URL: %q", u)
		}
		index[p] = u
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		fmt.Println("Not on the wiki: " + strings.Join(missing, ", "))
	}
	return index, nil
}

// refreshWikiImages writes wiki-images.json (gitignored), which the server loads when it starts.
func refreshWikiImages() error {
	images, err := imageFiles()
	if err != nil {
		return err
	}
	set := map[string]bool{}
	for _, f := range images {
		set[f] = true
	}
	files := make([]string, 0, len(set))
	for f := range set {
		files = append(files, f)
	}
	sort.Strings(files)
	urls, err := wikiURLs(files)
	if err != nil {
		return err
	}
	index, err := wikiIndex(images, urls)
	if err != nil {
		return err
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(index); err != nil { // map keys come out sorted
		return err
	}
	if err := os.WriteFile(filepath.Join(root, "wiki-images.json"), b.Bytes(), 0o644); err != nil {
		return err
	}
	fmt.Printf("wiki image index: %d URLs\n", len(index))
	return nil
}

func fetchAssetsMain(args []string) int {
	fs := flag.NewFlagSet("fetch-assets", flag.ExitOnError)
	skipMap := fs.Bool("skip-map", false, "skip downloading map tiles")
	skipImages := fs.Bool("skip-images", false, "skip vehicle pictures and item/building icons (wiki-images.json is still refreshed)")
	fs.Parse(args)
	if !*skipMap {
		if err := fetchMapTiles(); err != nil {
			fmt.Fprintln(os.Stderr, "map tiles:", err)
			return 1
		}
	}
	if err := refreshWikiImages(); err != nil { // even with --skip-images: missing pictures then redirect to the wiki
		fmt.Fprintln(os.Stderr, "wiki image index:", err)
		return 1
	}
	if *skipImages {
		return 0
	}
	vehicles := map[string]string{}
	for name, f := range vehicleImages {
		vehicles[filepath.Join(root, "img", name+".png")] = f
	}
	if err := downloadPictures(vehicles, 96, "vehicle pictures"); err != nil {
		fmt.Fprintln(os.Stderr, "vehicle pictures:", err)
		return 1
	}
	icons, err := iconFiles()
	if err != nil {
		fmt.Fprintln(os.Stderr, "items.json:", err)
		return 1
	}
	wanted := map[string]string{}
	for name, f := range icons {
		wanted[filepath.Join(root, "img", "icons", name)] = f
	}
	if err := downloadPictures(wanted, 64, "item/building icons"); err != nil {
		fmt.Fprintln(os.Stderr, "item/building icons:", err)
		return 1
	}
	return 0
}

// ---- generate-items ---------------------------------------------------------------------------------------------

var itemClasses = setOf("FGItemDescriptor", "FGResourceDescriptor", "FGItemDescriptorBiomass", "FGItemDescriptorNuclearFuel",
	"FGEquipmentDescriptor", "FGConsumableDescriptor", "FGPowerShardDescriptor", "FGItemDescriptorPowerBoosterFuel")

func decodeDocs(raw []byte) ([]byte, error) {
	if len(raw) >= 2 && ((raw[0] == 0xff && raw[1] == 0xfe) || (raw[0] == 0xfe && raw[1] == 0xff)) {
		le := raw[0] == 0xff
		raw = raw[2:]
		u := make([]uint16, len(raw)/2)
		for i := range u {
			if le {
				u[i] = uint16(raw[2*i]) | uint16(raw[2*i+1])<<8
			} else {
				u[i] = uint16(raw[2*i])<<8 | uint16(raw[2*i+1])
			}
		}
		return []byte(string(utf16.Decode(u))), nil
	}
	return bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), nil
}

// pyFloat writes a number the way Python's json does (300.0, not 300)
func pyFloat(v float64) string {
	s := strconv.FormatFloat(v, 'g', -1, 64)
	if !strings.ContainsAny(s, ".eEn") {
		s += ".0"
	}
	return s
}

func jsonString(s string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.Encode(s)
	return strings.TrimRight(b.String(), "\n")
}

func generateItemsMain(args []string) int {
	fs := flag.NewFlagSet("generate-items", flag.ExitOnError)
	gameDir := fs.String("game-dir", "", "Satisfactory install folder (contains CommunityResources)")
	fs.Parse(args)
	if *gameDir == "" {
		fmt.Fprintln(os.Stderr, "--game-dir is required")
		return 2
	}
	raw, err := os.ReadFile(filepath.Join(*gameDir, "CommunityResources", "Docs", "en-US.json"))
	if err == nil {
		raw, err = decodeDocs(raw)
	}
	var docs []struct {
		NativeClass string
		Classes     []map[string]any
	}
	if err == nil {
		err = json.Unmarshal(raw, &docs)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "en-US.json:", err)
		return 1
	}
	type item struct {
		name, kind, class string
		gas               bool
		energy            float64
	}
	byName := map[string]*item{}
	for _, g := range docs {
		native := g.NativeClass
		if i := strings.LastIndex(native, "."); i >= 0 {
			native = native[i+1:]
		}
		native = strings.TrimRight(native, "'")
		if !itemClasses[native] && !strings.HasPrefix(native, "FGAmmoType") && !strings.HasPrefix(native, "FGEquipment") {
			continue
		}
		for _, c := range g.Classes {
			str := func(k string) string { s, _ := c[k].(string); return s }
			name, form := strings.TrimSpace(str("mDisplayName")), str("mForm")
			if name == "" || form == "RF_INVALID" {
				continue
			}
			fluid := form == "RF_LIQUID" || form == "RF_GAS"
			it := &item{name: name, kind: "solid", class: str("ClassName"), gas: form == "RF_GAS"} // gases need no head lift
			if fluid {
				it.kind = "fluid"
			}
			e, _ := strconv.ParseFloat(str("mEnergyValue"), 64)
			if fluid {
				e *= 1000 // docs give fluids per litre
			}
			if e > 0 {
				it.energy = round(e, 3)
			}
			if _, seen := byName[name]; !seen {
				byName[name] = it
			}
		}
	}
	list := make([]*item, 0, len(byName))
	for _, it := range byName {
		list = append(list, it)
	}
	sort.Slice(list, func(a, b int) bool {
		la, lb := strings.ToLower(list[a].name), strings.ToLower(list[b].name)
		if la != lb {
			return la < lb
		}
		return list[a].name < list[b].name
	})
	var b strings.Builder
	b.WriteString("[\n")
	fluids := 0
	for i, it := range list {
		if i > 0 {
			b.WriteString(",\n")
		}
		fmt.Fprintf(&b, "{\n\"name\": %s,\n\"kind\": %s,\n\"class\": %s", jsonString(it.name), jsonString(it.kind), jsonString(it.class))
		if it.gas {
			b.WriteString(",\n\"gas\": true")
		}
		if it.energy > 0 {
			b.WriteString(",\n\"energy\": " + pyFloat(it.energy))
		}
		b.WriteString("\n}")
		if it.kind == "fluid" {
			fluids++
		}
	}
	b.WriteString("\n]")
	if err := os.WriteFile(filepath.Join(root, "items.json"), []byte(b.String()), 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Printf("items.json: %d items (%d fluids)\n", len(list), fluids)
	return 0
}
