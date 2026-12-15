package main

import (
	"math"
	"strings"
)

// spent fuel rods: waste per rod burned (wiki)
var waste = map[string]struct {
	item   string
	perRod float64
}{"Uranium Fuel Rod": {"Uranium Waste", 50}, "Plutonium Fuel Rod": {"Plutonium Waste", 10}}

type burn struct {
	item string
	rate float64 // per minute; negative = produced (nuclear waste)
}

// productionTotals: {item: [produced/min, consumed/min]} over every machine, including what generators burn.
func productionTotals(factories, extractors, generators []Obj, prodStats []Amount) map[string]*[2]float64 {
	tot := map[string]*[2]float64{}
	add := func(name string, i int, v float64) {
		if v == 0 {
			return
		}
		a := tot[name]
		if a == nil {
			a = &[2]float64{}
			tot[name] = a
		}
		a[i] += v
	}
	fuelOf := fuelPicker(generators)
	scale := fuelScale(prodStats, factories, generators, fuelOf)
	for _, list := range [][]Obj{factories, extractors} {
		for i := range list {
			for _, p := range list[i].Production {
				add(p.Name, 0, p.CurrentProd)
			}
			for _, c := range list[i].Ingredients {
				add(c.Name, 1, c.CurrentConsumed)
			}
		}
	}
	for i := range generators {
		for _, b := range generatorBurn(&generators[i], fuelOf, scale) {
			k := 0
			if b.rate > 0 {
				k = 1
			}
			add(b.item, k, math.Abs(b.rate))
		}
	}
	return tot
}

// loadedFuel: the fuel in a generator's tank ("" = none)
func loadedFuel(g *Obj) string {
	for _, f := range g.FuelInventory {
		if f.Amount > 0 && items[f.Name].Energy != 0 {
			return f.Name
		}
	}
	return ""
}

// fuelPicker: g -> fuel it burns. FuelInventory is empty while a generator burns its last piece, so a running
// generator with an empty tank is taken to burn what most generators of its type have loaded.
func fuelPicker(generators []Obj) func(*Obj) string {
	type count struct {
		fuels map[string]int
		order []string
	}
	counts := map[string]*count{}
	for i := range generators {
		g := &generators[i]
		if f := loadedFuel(g); f != "" {
			c := counts[g.Name]
			if c == nil {
				c = &count{fuels: map[string]int{}}
				counts[g.Name] = c
			}
			if c.fuels[f] == 0 {
				c.order = append(c.order, f)
			}
			c.fuels[f]++
		}
	}
	common := map[string]string{}
	for t, c := range counts {
		best := ""
		for _, f := range c.order { // the first one seen wins a tie
			if best == "" || c.fuels[f] > c.fuels[best] {
				best = f
			}
		}
		common[t] = best
	}
	return func(g *Obj) string {
		f := loadedFuel(g)
		if f != "" || !(g.RegulatedDemandProd > 0) {
			return f
		}
		return common[g.Name]
	}
}

// fuelScale: {fuel: 0..1}. A generator short on fuel stalls on and off, which one snapshot of RegulatedDemandProd
// can't see. FRM's getProdStats averages that over time once it lists fluids (FRM #324; older builds get fuel use
// wrong), so each fuel's generator total becomes FRM's figure minus what machines use, at most what those generators
// burn at full power. Returns the factor to apply to each generator's snapshot rate.
func fuelScale(prodStats []Amount, factories, generators []Obj, fuelOf func(*Obj) string) map[string]float64 {
	ps := map[string]*Amount{}
	fluids := false
	for i := range prodStats {
		ps[prodStats[i].Name] = &prodStats[i]
	}
	for _, p := range ps {
		if p.Type == "Liquid" || p.Type == "Gas" {
			fluids = true
		}
	}
	scale := map[string]float64{}
	if !fluids {
		return scale
	}
	own, full := map[string]float64{}, map[string]float64{}
	var order []string
	for i := range generators {
		g := &generators[i]
		if f := fuelOf(g); f != "" { // stalled generators with fuel count toward full power, not toward the snapshot rate
			e := items[f].Energy
			if _, seen := own[f]; !seen {
				order = append(order, f)
			}
			own[f] += g.RegulatedDemandProd * 60 / e
			full[f] += g.ProductionCapacity * 60 / e
		}
	}
	for _, fuel := range order {
		rate := own[fuel]
		p, ok := ps[fuel]
		if !(rate > 0) || !ok {
			continue
		}
		machineUse := 0.0
		for i := range factories {
			for _, c := range factories[i].Ingredients {
				if c.Name == fuel {
					machineUse += c.CurrentConsumed
				}
			}
		}
		scale[fuel] = finite(min(full[fuel], max(0, p.CurrentConsumed-machineUse)) / rate)
	}
	return scale
}

// generatorOutput: current generator output; geothermal reports its fluctuating base power as production capacity.
func generatorOutput(g *Obj) float64 {
	if g.IsPaused || (g.PowerInfo != nil && g.PowerInfo.FuseTriggered) {
		return 0
	}
	if strings.Contains(strings.ToLower(g.ClassName), "geothermal") {
		return g.ProductionCapacity
	}
	return g.RegulatedDemandProd
}

// generatorBurn: what a generator uses right now.
func generatorBurn(g *Obj, fuelOf func(*Obj) string, scale map[string]float64) []burn {
	var out []burn
	fuel := fuelOf(g)
	mw := g.RegulatedDemandProd
	if fuel != "" {
		if s, ok := scale[fuel]; ok {
			mw *= s
		}
	}
	if mw > 0 && fuel != "" {
		if e := items[fuel].Energy; e != 0 {
			rate := mw * 60 / e
			out = append(out, burn{fuel, rate})
			if w, ok := waste[fuel]; ok {
				out = append(out, burn{w.item, -rate * w.perRod})
			}
		}
	}
	if s := g.Supplement; s != nil && s.CurrentConsumed != 0 && s.Name != "" && s.Name != "N/A" {
		out = append(out, burn{s.Name, s.CurrentConsumed})
	}
	return out
}
