package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// The parts of FRM's answers this server reads itself (the page reads the rest). Decoding into typed structs only
// keeps what's needed, which is much quicker and smaller than generic maps for the big lists (getBelts runs to MBs).
// A field FRM doesn't send stays at its zero value, or nil where "missing" means something different from 0.

type Vec struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	Z float64 `json:"z"`
}

type Box struct {
	Min *Vec `json:"min"`
	Max *Vec `json:"max"`
}

type PowerInfo struct {
	CircuitGroupID   *float64
	CircuitID        *float64
	FuseTriggered    bool
	PowerConsumed    float64
	MaxPowerConsumed float64
}

// circuit: the circuit ID, or -1 when it isn't on one (or FRM doesn't say)
func (p *PowerInfo) circuit() float64 {
	if p == nil || p.CircuitID == nil {
		return -1
	}
	return *p.CircuitID
}

// Amount: an item stack, a production / consumption line, a prod-stats row or a freight platform.
type Amount struct {
	ID              string // a freight platform's
	Name            string
	ClassName       string
	Amount          float64
	CurrentProd     float64
	MaxProd         float64
	CurrentConsumed float64
	MaxConsumed     float64
	Type            string
	Inventory       []Amount // freight platform contents (CargoInventory)
}

// Obj: any building or part FRM lists (machines, generators, belts, pipes, pumps, storage, stations, tubes…).
type Obj struct {
	ID          string
	Name        string
	ClassName   string
	Recipe      *string
	Location    *Vec `json:"location"`
	BoundingBox *Box
	PowerInfo   *PowerInfo

	Production  []Amount `json:"production"`
	Ingredients []Amount `json:"ingredients"`

	RegulatedDemandProd float64
	ProductionCapacity  float64
	IsPaused            bool
	IsProducing         bool
	FuelInventory       []Amount
	Supplement          *Amount

	Inventory       []Amount
	OutputInventory []Amount // a drone port's: what came in by drone, waiting for a belt
	CargoInventory  []Amount

	SplineData      []Vec
	Location0       *Vec `json:"location0"`
	Location1       *Vec `json:"location1"`
	Connected0      bool
	Connected1      bool
	ConnectedTo0    *string
	ConnectedTo1    *string
	ConnectedType0  *string
	ConnectedType1  *string
	ConnectionType0 string
	ConnectionType1 string
	Length          float64

	Fluid          string
	Content        float64
	Capacity       float64
	Flow           *float64
	MaxFlow        *float64
	FlowLimit      *float64
	DesignHeadLift *float64
	MaxHeadLift    *float64
	HeadLift       *float64
}

// powerFree: the No Power game rule is on, so buildings work without being wired up. FRM doesn't report the rule, but a
// machine that runs on no circuit gives it away (not a resource well's extractor: only its pressurizer is ever wired up).
func powerFree(machines ...[]Obj) bool {
	for _, l := range machines {
		for i := range l {
			if m := &l[i]; m.IsProducing && m.PowerInfo != nil && m.PowerInfo.CircuitID != nil && *m.PowerInfo.CircuitID < 0 && !strings.Contains(m.ClassName, "FrackingExtractor") {
				return true
			}
		}
	}
	return false
}

func (o *Obj) loc(k int) *Vec {
	if k == 0 {
		return o.Location0
	}
	return o.Location1
}

func (o *Obj) connectedTo(k int) string {
	p := o.ConnectedTo0
	if k == 1 {
		p = o.ConnectedTo1
	}
	if p == nil {
		return ""
	}
	return *p
}

func (o *Obj) connected(k int) bool {
	if k == 0 {
		return o.Connected0
	}
	return o.Connected1
}

func (o *Obj) at() Vec {
	if o.Location != nil {
		return *o.Location
	}
	return Vec{}
}

type PowerGroup struct {
	CircuitGroupID   float64
	PowerProduction  float64
	PowerConsumed    float64
	PowerCapacity    float64
	PowerMaxConsumed float64
	BatteryPercent   float64
	BatteryInput     float64
	BatteryOutput    float64
	BatteryCapacity  float64
	FuseTriggered    bool
}

type SinkTotal struct {
	TotalPoints float64
}

type SessionInfo struct {
	SessionName string
}

type SinkListEntry struct {
	ClassName string
	Points    float64
}

// ---- items.json -----------------------------------------------------------------------------------------

type Item struct {
	Name   string  `json:"name"`
	Kind   string  `json:"kind"`
	Class  string  `json:"class"`
	Energy float64 `json:"energy,omitempty"`
	Gas    bool    `json:"gas,omitempty"`
}

var items = map[string]Item{}

func loadItems() {
	raw, err := os.ReadFile(filepath.Join(root, "items.json"))
	if err != nil {
		return
	}
	var list []Item
	if json.Unmarshal(raw, &list) != nil {
		return
	}
	m := make(map[string]Item, len(list))
	for _, i := range list {
		m[i.Name] = i
	}
	items = m
}
