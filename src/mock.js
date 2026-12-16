// Deterministic mock data — used when MOCK_MODE=1 or no HYPERDRIVE binding.
// Clearly labelled in API responses (source:"mock") so it is never mistaken for live data.
export const mockCars = [
  { id: 1, name: "Model S", model: "S", display_priority: 1 },
  { id: 2, name: "Model Y", model: "Y", display_priority: 2 },
];
function series(days, base, amp) {
  return Array.from({ length: Math.min(days, 90) }, (_, i) => ({
    day: new Date(Date.now() - (days - i) * 864e5).toISOString().slice(0, 10),
    value: +(base + Math.sin(i / 5) * amp).toFixed(2),
  }));
}
export function mockPayload(view, carId = 1, days = 30) {
  const car = mockCars.find(c => c.id === carId) || mockCars[0];
  const common = { source: "mock", view, car, days, generated_at: new Date().toISOString() };
  if (view === "cars") return { source: "mock", cars: mockCars };
  if (view === "overview") return { ...common, soc: 72, range_km: 342, odometer_km: 88740, last_seen: new Date().toISOString(),
    kpis: { distance_km: 1240, drives: 42, charge_kwh: 286, charge_cost: 41.2, efficiency_wh_km: 168 },
    daily_distance: series(days, 41, 18) };
  if (view === "drives") return { ...common, rows: Array.from({length:10},(_,i)=>({id:i+1,start_date:new Date(Date.now()-i*864e5).toISOString(),distance_km:+(18+i*3.2).toFixed(1),duration_min:32+i*4,start_address:"Home",end_address:"Destination",efficiency_wh_km:165+i})) };
  if (view === "charges") return { ...common, rows: Array.from({length:8},(_,i)=>({id:i+1,start_date:new Date(Date.now()-i*3*864e5).toISOString(),charge_energy_added:+(22+i).toFixed(1),cost:+(3.1+i*.4).toFixed(2),location:"Home",dc:i%4===0})) };
  if (view === "battery") return { ...common, max_range_km: 475, degradation_pct: 6.4, series: series(days, 476, 3) };
  return { ...common, series: series(days, 100, 20), rows: [],
    note: "Mock fallback — connect Hyperdrive for live TeslaMate data." };
}
export const VIEWS = ["overview","charge-level","charges","charge-details","charging-stats","battery-health","projected-range","drive-stats","drives","drive-details","efficiency","locations","mileage","states","statistics","temperatures","timeline","trip","updates","vampire-drain","visited"];
