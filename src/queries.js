// Read-only queries against a compatible Postgres schema. Units in Postgres: km, °C, kWh.
// NEVER select from private.tokens. All user input is validated to ints
// in index.js and bound as parameters ($1,$2) — no string interpolation.
const SINCE = `now() - ($2::int * interval '1 day')`;
export const QUERIES = {
  cars: { text: `SELECT id, name, model, display_priority FROM cars ORDER BY display_priority NULLS LAST, id`, params: [] },
  overview: { text: `
    SELECT (SELECT battery_level FROM positions WHERE car_id=$1 ORDER BY date DESC LIMIT 1) AS soc,
           (SELECT ideal_battery_range_km FROM positions WHERE car_id=$1 ORDER BY date DESC LIMIT 1) AS range_km,
           (SELECT odometer FROM positions WHERE car_id=$1 ORDER BY date DESC LIMIT 1) AS odometer_km,
           (SELECT max(date) FROM positions WHERE car_id=$1) AS last_seen,
           (SELECT coalesce(sum(distance),0) FROM drives WHERE car_id=$1 AND start_date > ${SINCE}) AS distance_km,
           (SELECT count(*)::int FROM drives WHERE car_id=$1 AND start_date > ${SINCE}) AS drives,
           (SELECT coalesce(sum(charge_energy_added),0) FROM charging_processes WHERE car_id=$1 AND start_date > ${SINCE}) AS charge_kwh,
           (SELECT coalesce(sum(cost),0) FROM charging_processes WHERE car_id=$1 AND start_date > ${SINCE}) AS charge_cost`,
    params: ["car","days"] },
  drives: { text: `SELECT d.id, d.start_date, d.end_date, d.distance AS distance_km, d.duration_min,
      sa.display_name AS start_address, ea.display_name AS end_address
    FROM drives d LEFT JOIN addresses sa ON sa.id=d.start_address_id
    LEFT JOIN addresses ea ON ea.id=d.end_address_id
    WHERE d.car_id=$1 AND d.start_date > ${SINCE} ORDER BY d.start_date DESC LIMIT 200`, params:["car","days"] },
  charges: { text: `SELECT cp.id, cp.start_date, cp.end_date, cp.charge_energy_added, cp.cost,
      coalesce(g.name, a.display_name) AS location,
      EXISTS (SELECT 1 FROM charges c WHERE c.charging_process_id=cp.id AND coalesce(c.charger_phases,0)=0) AS dc
    FROM charging_processes cp LEFT JOIN addresses a ON a.id=cp.address_id
    LEFT JOIN geofences g ON g.id=cp.geofence_id
    WHERE cp.car_id=$1 AND cp.start_date > ${SINCE} ORDER BY cp.start_date DESC LIMIT 200`, params:["car","days"] },
  "charge-level": { text: `SELECT date_trunc('hour',date) AS bucket, avg(battery_level) AS value FROM positions
    WHERE car_id=$1 AND date > ${SINCE} GROUP BY 1 ORDER BY 1`, params:["car","days"] },
  "battery-health": { text: `SELECT date_trunc('day',date) AS bucket, max(ideal_battery_range_km) AS value
    FROM positions WHERE car_id=$1 AND battery_level>=90 AND date > ${SINCE} GROUP BY 1 ORDER BY 1`, params:["car","days"] },
  "projected-range": { text: `SELECT date_trunc('day',date) AS bucket, avg(ideal_battery_range_km) AS value
    FROM positions WHERE car_id=$1 AND date > ${SINCE} GROUP BY 1 ORDER BY 1`, params:["car","days"] },
  mileage: { text: `SELECT date_trunc('day',start_date) AS bucket, sum(distance) AS value FROM drives
    WHERE car_id=$1 AND start_date > ${SINCE} GROUP BY 1 ORDER BY 1`, params:["car","days"] },
  temperatures: { text: `SELECT date_trunc('day',date) AS bucket, avg(outside_temp) AS value, avg(inside_temp) AS inside
    FROM positions WHERE car_id=$1 AND date > ${SINCE} GROUP BY 1 ORDER BY 1`, params:["car","days"] },
  states: { text: `SELECT state, sum(extract(epoch FROM (end_date-start_date))/3600) AS hours FROM states
    WHERE car_id=$1 AND start_date > ${SINCE} GROUP BY state ORDER BY hours DESC`, params:["car","days"] },
  locations: { text: `SELECT coalesce(g.name,a.display_name) AS location, count(*)::int AS visits
    FROM charging_processes cp LEFT JOIN addresses a ON a.id=cp.address_id LEFT JOIN geofences g ON g.id=cp.geofence_id
    WHERE cp.car_id=$1 AND cp.start_date > ${SINCE} GROUP BY 1 ORDER BY visits DESC LIMIT 50`, params:["car","days"] },
  updates: { text: `SELECT start_date, end_date, version FROM updates WHERE car_id=$1 ORDER BY start_date DESC LIMIT 50`, params:["car"] },
  "vampire-drain": { text: `SELECT date_trunc('day',date) AS bucket,
      max(ideal_battery_range_km)-min(ideal_battery_range_km) AS value FROM positions
    WHERE car_id=$1 AND date > ${SINCE} GROUP BY 1 ORDER BY 1`, params:["car","days"] },
};
// Views without a dedicated query above reuse a sensible base query.
export const VIEW_ALIAS = {
  "charge-details":"charges","charging-stats":"charges","drive-stats":"drives",
  "drive-details":"drives","efficiency":"mileage","statistics":"overview",
  "timeline":"states","trip":"drives","visited":"locations",
};
export function queryFor(view){ return QUERIES[VIEW_ALIAS[view]||view] || null; }
