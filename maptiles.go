package main

// Map backgrounds: tile pyramids from Satisfactory Interactive Map (Contoured, Terrain) and Satisfactory Calculator
// (Default, Realistic). The page asks for /map-tiles/<texture>/<z>/<y>/<x>.webp; a tile fetch-assets downloaded is
// served from map-tiles/, any other tile in range redirects to its source, so a host that skipped them (to save disk
// and bandwidth, e.g. a free render.com instance) still shows every background.

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
)

const (
	interactiveTileURL = "https://satisfactoryinteractivemap.com/tiles"
	calculatorTileURL  = "https://static.satisfactory-calculator.com/imgMap"
)

var (
	interactiveLayers = map[string]string{"interactive-game": "game", "interactive-terrain": "terrain"}
	calculatorLayers  = map[string]string{"calculator-game": "gameLayer", "calculator-realistic": "realisticLayer"}
	mapTextures       = []string{"calculator-game", "interactive-game", "interactive-terrain", "calculator-realistic"}
	mapTilePath       = regexp.MustCompile(`^/map-tiles/([A-Za-z0-9._~-]+)/([1-6])/([0-9]{1,2})/([0-9]{1,2}).webp$`)
)

// tileRange: the tile numbers [lo, hi) a texture has at zoom z, along y, or along x when xAxis.
func tileRange(texture string, z int, xAxis bool) (lo, hi int) {
	if _, ok := interactiveLayers[texture]; ok && z >= 1 && z <= 5 {
		return 0, 1 << z
	}
	if _, ok := calculatorLayers[texture]; ok && z >= 3 && z <= 6 {
		count := 1 << (z - 1)
		end := (9*count + 7) / 8
		if xAxis && count%8 == 0 { // the calculator's west bound is slightly west of the dashboard's
			end++
		}
		return count / 8, end
	}
	return 0, 0
}

// tileURL: where a tile comes from, or "" when there's no such tile.
func tileURL(texture string, z, x, y int) string {
	xlo, xhi := tileRange(texture, z, true)
	ylo, yhi := tileRange(texture, z, false)
	if x < xlo || x >= xhi || y < ylo || y >= yhi {
		return ""
	}
	if layer, ok := calculatorLayers[texture]; ok {
		return fmt.Sprintf("%s/%s/Stable/%d/%d/%d.webp", calculatorTileURL, layer, z, x, y)
	}
	return fmt.Sprintf("%s/%s/%d/%d/%d.webp", interactiveTileURL, interactiveLayers[texture], z, y, x)
}

// mapTileFile: where fetch-assets keeps a tile.
func mapTileFile(texture string, z, x, y int) string {
	return filepath.Join(root, "map-tiles", texture, strconv.Itoa(z), strconv.Itoa(y), strconv.Itoa(x)+".webp")
}

func serveMapTile(w http.ResponseWriter, r *http.Request, p string) {
	m := mapTilePath.FindStringSubmatch(p)
	if m == nil {
		sendError(w, http.StatusNotFound)
		return
	}
	z, _ := strconv.Atoi(m[2])
	y, _ := strconv.Atoi(m[3])
	x, _ := strconv.Atoi(m[4])
	u := tileURL(m[1], z, x, y)
	if u == "" {
		sendError(w, http.StatusNotFound)
		return
	}
	if _, err := os.Stat(mapTileFile(m[1], z, x, y)); err != nil { // not downloaded here: the browser gets it from the source
		h := w.Header()
		h.Set("Location", u)
		h.Set("Cache-Control", "max-age=86400")
		h.Set("Content-Length", "0")
		w.WriteHeader(http.StatusFound)
		return
	}
	serveFile(w, r, p)
}

// validWebp: a whole WebP file (RIFF header with the right length).
func validWebp(b []byte) bool {
	return len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP" &&
		int(uint32(b[4])|uint32(b[5])<<8|uint32(b[6])<<16|uint32(b[7])<<24)+8 == len(b)
}

func validMapTile(path string) bool {
	b, err := os.ReadFile(path)
	return err == nil && validWebp(b)
}
