// Live EV data API — ported from the Space's embedded reference server.
// query(text, params) must return { rows } (postgres.js sql.unsafe wrapped).
// Read-only SELECTs only; never private.tokens, never cars.version.
const num = v => (v == null ? null : Number(v));
const envNum = k => (typeof process !== "undefined" && process.env?.[k] ? Number(process.env[k]) : null);
const CUSTOM_KWH_NEW = envNum("CUSTOM_KWH_NEW");
const CUSTOM_MAX_RANGE = envNum("CUSTOM_MAX_RANGE");

// Compact rows for the wire + browser memory: drop null fields
// (repeated JSON keys dominate a multi-year bootstrap) and round
// floats to display precision. Frontend null-checks with == null,
// so a missing key behaves identically.
const roundTo=(v,dp)=>{const f=10**dp;return Math.round(v*f)/f;};
function compactRow(o){
  const out={};
  for(const [k,v] of Object.entries(o)){
    if(v==null) continue;
    if(Array.isArray(v)){ out[k]=v.map(x=>typeof x==='number'?roundTo(x,2):x); continue; }
    if(typeof v!=='number'||!Number.isFinite(v)){ out[k]=v; continue; }
    if(/lat|lng|latitude|longitude/i.test(k)) out[k]=roundTo(v,5);
    else if(/temp|power|speed/i.test(k)) out[k]=roundTo(v,1);
    else if(/elevation|ascent|descent|radius/i.test(k)) out[k]=Math.round(v);
    else out[k]=roundTo(v,2);
  }
  return out;
}
const compactRows=rows=>rows.map(compactRow);
// Cap detail series: charts/maps don't need >~1000 points, and a
// 5000-point drive held in tab + server cache is pure memory.
function downsample(points,max=1000){
  if(points.length<=max) return points;
  const stride=Math.ceil(points.length/max), out=[];
  for(let i=0;i<points.length;i+=stride) out.push(points[i]);
  if(out[out.length-1]!==points[points.length-1]) out.push(points[points.length-1]);
  return out;
}


// ---- Battery-health $aux derivation (port of the Grafana query) ----
// MaxRangeNew: best projected 100% rated range seen early in the
// car's charge history (or the custom override). CurrentRange: mean
// projected 100% range from recent charges ending at >= 50%.
// UsableNew = MaxRangeNew x RatedEfficiency (or custom kWh),
// CurrentCapacity = CurrentRange x RatedEfficiency,
// degradation = 100 - (CurrentCapacity x 100 / UsableNew).
// Factory usable capacity (kWh) by model/trim, from BMS readings and
// EV databases (Tesla does not publish usable). Used as the "when new"
// baseline; CUSTOM_KWH_NEW overrides, history estimate is fallback.
function factoryUsableKwh(car) {
  const trim = String(car?.trim_badging || car?.marketing_name || "");
  const model = String(car?.model || "").toUpperCase();
  const num3 = trim.match(/\b(40|60|70|75|85|90|100)d?\b/i);
  if (model === "S" || model === "X") {
    const pack = num3 ? Number(num3[1]) : null;
    const table = { 40: 40, 60: 62.4, 70: 68.8, 75: 72.6, 85: 77.5, 90: 81.8, 100: 95 };
    if (pack && table[pack]) return table[pack];
    if (/plaid|long range/i.test(trim)) return 95;
  }
  if (model === "3" || model === "Y") {
    if (/standard|sr\b|rwd/i.test(trim)) return car?.lfp_battery ? 60.5 : 57.5;
    if (/long range|performance|74d|p74d/i.test(trim)) return 78.8;
  }
  return null;
}
async function batteryAux(query, carId, efficiency, car) {
  const q = await query(`
    WITH projected AS (
      SELECT end_date,
             end_rated_range_km / NULLIF(end_battery_level, 0) * 100
               AS range_100
        FROM charging_processes
       WHERE car_id = $1
         AND end_date IS NOT NULL
         AND end_battery_level >= 50
         AND end_rated_range_km IS NOT NULL
    ),
    settings_row AS (
      SELECT unit_of_length FROM settings ORDER BY id LIMIT 1
    )
    SELECT
      (SELECT MAX(range_100) FROM projected) AS max_range_new,
      (SELECT AVG(range_100) FROM projected
        WHERE end_date >= now() - interval '90 days')
        AS current_range,
      (SELECT (CASE WHEN (SELECT unit_of_length FROM settings_row)::text = 'mi' THEN (MAX(range_100)::numeric) * 0.621371 ELSE (MAX(range_100)::numeric) END)
         FROM projected) AS max_range_new_converted,
      (SELECT COUNT(*) FROM projected) AS samples
  `, [carId]);
  const r = q.rows[0] || {};
  const maxRangeNewKm = CUSTOM_MAX_RANGE || num(r.max_range_new);
  const currentRangeKm = num(r.current_range);
  const factoryKwh = factoryUsableKwh(car);
  const usableNewKwh = CUSTOM_KWH_NEW || factoryKwh ||
    (maxRangeNewKm && efficiency ? maxRangeNewKm * efficiency : null);
  const currentCapacityKwh =
    (currentRangeKm && efficiency) ? currentRangeKm * efficiency : null;
  const degradationPct = (usableNewKwh && currentCapacityKwh)
    ? 100 - (currentCapacityKwh * 100 / usableNewKwh) : null;
  return {
    maxRangeNewKm, currentRangeKm, usableNewKwh, currentCapacityKwh,
    degradationPct, ratedEfficiencyKwhKm: efficiency,
    customKwhNew: CUSTOM_KWH_NEW, customMaxRangeKm: CUSTOM_MAX_RANGE,
    factoryKwh, usableNewSource: CUSTOM_KWH_NEW ? 'custom' : factoryKwh ? 'factory' : 'history',
    samples: num(r.samples)
  };
}

// ---- Shared gross-consumption query ----
// Identical definition in Charging Stats, Efficiency, Statistics
// and Trip: energy charged in the window, corrected by the change
// in stored range between the window edges (so vampire/idle loss
// counts), divided by distance driven. Net consumption is the
// drives-only figure: sum((start - end preferred range) x
// cars.efficiency) / sum(distance).
async function consumption(query, carId, days) {
  const q = await query(`
    WITH win AS (
      SELECT now() - ($2 || ' days')::interval AS from_ts, now() AS to_ts
    ),
    pref AS (
      SELECT COALESCE((SELECT preferred_range FROM settings
                        ORDER BY id LIMIT 1), 'rated') AS p
    ),
    drv AS (
      SELECT COALESCE(SUM(distance), 0) AS distance_km,
             COALESCE(SUM(
               (CASE WHEN (SELECT p FROM pref) = 'ideal'
                     THEN start_ideal_range_km - end_ideal_range_km
                     ELSE start_rated_range_km - end_rated_range_km
                END) * c.efficiency), 0) AS net_kwh
        FROM drives d JOIN cars c ON c.id = d.car_id, win
       WHERE d.car_id = $1 AND d.end_date IS NOT NULL
         AND d.start_date >= win.from_ts AND d.start_date <= win.to_ts
    ),
    chg AS (
      SELECT COALESCE(SUM(charge_energy_added), 0) AS charged_kwh
        FROM charging_processes cp, win
       WHERE cp.car_id = $1 AND cp.end_date IS NOT NULL
         AND cp.start_date >= win.from_ts AND cp.start_date <= win.to_ts
    ),
    edge AS (
      SELECT
        (SELECT CASE WHEN (SELECT p FROM pref) = 'ideal'
                     THEN ideal_battery_range_km
                     ELSE rated_battery_range_km END
           FROM positions, win
          WHERE car_id = $1 AND date <= win.from_ts
          ORDER BY date DESC LIMIT 1) AS range_start_km,
        (SELECT CASE WHEN (SELECT p FROM pref) = 'ideal'
                     THEN ideal_battery_range_km
                     ELSE rated_battery_range_km END
           FROM positions, win
          WHERE car_id = $1 AND date <= win.to_ts
          ORDER BY date DESC LIMIT 1) AS range_end_km
    )
    SELECT drv.distance_km, drv.net_kwh, chg.charged_kwh,
           edge.range_start_km, edge.range_end_km,
           (SELECT efficiency FROM cars WHERE id = $1) AS efficiency,
           (SELECT (CASE WHEN (SELECT unit_of_length FROM settings
                ORDER BY id LIMIT 1)::text = 'mi' THEN (drv.distance_km::numeric) * 0.621371 ELSE (drv.distance_km::numeric) END)) AS distance_converted
      FROM drv, chg, edge
  `, [carId, String(days)]);
  const r = q.rows[0] || {};
  const distanceKm = num(r.distance_km) || 0;
  const netKwh = num(r.net_kwh) || 0;
  const eff = num(r.efficiency) || 0;
  const rangeDeltaKm =
    (num(r.range_start_km) || 0) - (num(r.range_end_km) || 0);
  const grossKwh = (num(r.charged_kwh) || 0) + rangeDeltaKm * eff;
  return {
    days, distanceKm, netKwh, grossKwh,
    chargedKwh: num(r.charged_kwh) || 0,
    netKwhPer100Km: distanceKm > 0 ? netKwh / distanceKm * 100 : null,
    grossKwhPer100Km: distanceKm > 0 ? grossKwh / distanceKm * 100 : null
  };
}

export async function liveBootstrap(query, req={}) {
    try {
    const [settingsQ, carsQ, drivesQ, chargesQ, statesQ,
           updatesQ, geofencesQ, addressesQ, positionsQ] =
      await Promise.all([
      // Single-row settings: units, preferred range, theme.
      query(`
        SELECT unit_of_length, unit_of_temperature, unit_of_pressure,
               preferred_range, base_url, grafana_url, language,
               theme_mode
          FROM settings ORDER BY id LIMIT 1`),
      // Cars ordered by display_priority, with car_settings and the
      // latest positions row (last-known state) + current states row.
      // NOTE: cars.version is legacy and absent from the current
      // schema — firmware comes from the updates table.
      query(`
        SELECT c.id, c.eid, c.vid, c.vin, c.name, c.model,
               c.efficiency, c.trim_badging, c.marketing_name,
               c.exterior_color, c.wheel_type, c.spoiler_type,
               c.display_priority,
               cs.suspend_min, cs.suspend_after_idle_min,
               cs.req_not_unlocked, cs.free_supercharging,
               cs.use_streaming_api, cs.enabled, cs.lfp_battery,
               p.date AS seen_at, p.latitude, p.longitude, p.elevation,
               p.speed, p.power, p.odometer, p.ideal_battery_range_km,
               p.est_battery_range_km, p.rated_battery_range_km,
               p.battery_level, p.usable_battery_level,
               p.battery_heater, p.battery_heater_on,
               p.battery_heater_no_power, p.outside_temp, p.inside_temp,
               p.fan_status, p.driver_temp_setting,
               p.passenger_temp_setting, p.is_climate_on,
               p.is_rear_defroster_on, p.is_front_defroster_on,
               p.tpms_pressure_fl, p.tpms_pressure_fr,
               p.tpms_pressure_rl, p.tpms_pressure_rr,
               (CASE WHEN (SELECT unit_of_temperature FROM settings
                   ORDER BY id LIMIT 1)::text = 'F' THEN (p.outside_temp::numeric) * 9/5 + 32 ELSE (p.outside_temp::numeric) END) AS outside_temp_converted,
               (CASE WHEN (SELECT unit_of_pressure FROM settings
                   ORDER BY id LIMIT 1)::text = 'psi' THEN (p.tpms_pressure_fl::numeric) * 14.5038 ELSE (p.tpms_pressure_fl::numeric) END) AS tpms_fl_converted,
               s.state AS current_state, s.start_date AS state_since, s.end_date AS state_until,
               (SELECT version FROM updates u WHERE u.car_id = c.id
                 ORDER BY u.start_date DESC LIMIT 1) AS firmware,
               (SELECT COALESCE(g.name, a.display_name)
                  FROM drives d
                  LEFT JOIN geofences g ON g.id = d.end_geofence_id
                  LEFT JOIN addresses a ON a.id = d.end_address_id
                 WHERE d.car_id = c.id AND d.end_date IS NOT NULL
                 ORDER BY d.end_date DESC LIMIT 1) AS last_place
          FROM cars c
          LEFT JOIN car_settings cs ON cs.id = c.settings_id
          LEFT JOIN LATERAL (
            SELECT * FROM positions WHERE car_id = c.id
             ORDER BY date DESC LIMIT 1) p ON true
          LEFT JOIN LATERAL (
            -- Latest state row, open or closed. Filtering to
            -- end_date IS NULL picks up stale open rows left by
            -- TeslaFi/Teslascope imports (e.g. an 'online' row
            -- starting at import history start, years ago) when
            -- no newer open row exists.
            SELECT state, start_date, end_date FROM states
             WHERE car_id = c.id
             ORDER BY start_date DESC LIMIT 1) s ON true
         ORDER BY c.display_priority NULLS LAST, c.id`),
      // All drives, complete and incomplete (end_date/distance may
      // be NULL). No stored consumption columns — the client
      // computes energy from range deltas x cars.efficiency.
      // Geofence names win over reverse-geocoded addresses.
      query(`
        SELECT d.id, d.car_id, d.start_date, d.end_date,
               d.start_position_id, d.end_position_id,
               d.start_address_id, d.end_address_id,
               d.start_geofence_id, d.end_geofence_id,
               d.outside_temp_avg, d.inside_temp_avg,
               d.speed_max, d.power_max, d.power_min,
               d.start_ideal_range_km, d.end_ideal_range_km,
               d.start_rated_range_km, d.end_rated_range_km,
               d.start_km, d.end_km, d.distance, d.duration_min,
               d.ascent, d.descent,
               (CASE WHEN (SELECT unit_of_length FROM settings
                   ORDER BY id LIMIT 1)::text = 'mi' THEN (d.distance::numeric) * 0.621371 ELSE (d.distance::numeric) END) AS distance_converted,
               (CASE WHEN (SELECT unit_of_length FROM settings
                   ORDER BY id LIMIT 1)::text = 'mi' THEN (d.ascent::numeric) * 3.28084 ELSE (d.ascent::numeric) END) AS ascent_converted,
               COALESCE(sg.name, sa.display_name, 'Unknown')
                 AS start_place,
               COALESCE(eg.name, ea.display_name, 'Unknown')
                 AS end_place,
               sa.city AS start_city, ea.city AS end_city,
               sa.state AS start_state, ea.state AS end_state,
               sa.country AS start_country, ea.country AS end_country,
               sp.battery_level AS start_soc,
               ep.battery_level AS end_soc,
               sp.latitude AS start_lat, sp.longitude AS start_lng,
               ep.latitude AS end_lat, ep.longitude AS end_lng
          FROM drives d
          LEFT JOIN geofences sg ON sg.id = d.start_geofence_id
          LEFT JOIN addresses sa ON sa.id = d.start_address_id
          LEFT JOIN geofences eg ON eg.id = d.end_geofence_id
          LEFT JOIN addresses ea ON ea.id = d.end_address_id
          LEFT JOIN positions sp ON sp.id = d.start_position_id
          LEFT JOIN positions ep ON ep.id = d.end_position_id
         ORDER BY d.start_date DESC
         LIMIT 10000`),
      // Charging sessions. AC/DC via mode() WITHIN GROUP on
      // charger_phases; cost is charging_processes.cost (geofence
      // billing: cost_per_unit x kWh or x minutes + session_fee,
      // 0 with free_supercharging) as the upstream logger computed it.
      query(`
        SELECT cp.id, cp.car_id, cp.position_id, cp.address_id,
               cp.geofence_id, cp.start_date, cp.end_date,
               cp.charge_energy_added, cp.charge_energy_used,
               cp.start_ideal_range_km, cp.end_ideal_range_km,
               cp.start_rated_range_km, cp.end_rated_range_km,
               cp.start_battery_level, cp.end_battery_level,
               cp.duration_min, cp.outside_temp_avg, cp.cost,
               COALESCE(g.name, a.display_name, 'Charging') AS place,
               a.city, a.state, a.country,
               a.latitude, a.longitude,
               g.latitude AS geofence_lat, g.longitude AS geofence_lng,
               (SELECT mode() WITHIN GROUP (ORDER BY charger_phases)
                  FROM charges WHERE charging_process_id = cp.id)
                 AS charger_phases_mode,
               (SELECT MAX(charger_power) FROM charges
                 WHERE charging_process_id = cp.id) AS max_power,
               (SELECT BOOL_OR(fast_charger_present) FROM charges
                 WHERE charging_process_id = cp.id)
                 AS fast_charger_present,
               (SELECT MAX(fast_charger_brand) FROM charges
                 WHERE charging_process_id = cp.id)
                 AS fast_charger_brand,
               (SELECT MAX(fast_charger_type) FROM charges
                 WHERE charging_process_id = cp.id)
                 AS fast_charger_type,
               (SELECT MAX(conn_charge_cable) FROM charges
                 WHERE charging_process_id = cp.id) AS conn_charge_cable
          FROM charging_processes cp
          LEFT JOIN geofences g ON g.id = cp.geofence_id
          LEFT JOIN addresses a ON a.id = cp.address_id
         ORDER BY cp.start_date DESC
         LIMIT 10000`),
      // State history, time-bounded to the last year.
      query(`
        SELECT id, car_id, state, start_date, end_date
          FROM states
         WHERE start_date >= now() - interval '365 days'
         ORDER BY start_date DESC
         LIMIT 20000`),
      query(`
        SELECT id, car_id, start_date, end_date, version
          FROM updates ORDER BY start_date DESC LIMIT 500`),
      query(`
        SELECT id, name, latitude, longitude, radius, billing_type,
               cost_per_unit, session_fee
          FROM geofences ORDER BY name`),
      // Only addresses actually referenced by drives/charges.
      query(`
        SELECT a.id, a.display_name, a.osm_id, a.osm_type,
               a.latitude, a.longitude, a.name, a.house_number, a.road,
               a.neighbourhood, a.city, a.county, a.postcode, a.state,
               a.state_district, a.country
          FROM addresses a
         WHERE a.id IN (SELECT start_address_id FROM drives
                         UNION SELECT end_address_id FROM drives
                         UNION SELECT address_id
                           FROM charging_processes)
         ORDER BY a.display_name
         LIMIT 5000`),
      // Daily positions series (latest row per car per day),
      // time-bounded. Intraday detail comes from the per-drive /
      // per-charge endpoints below.
      query(`
        SELECT DISTINCT ON (car_id, date_trunc('day', date))
               car_id, date, latitude, longitude, elevation, odometer,
               ideal_battery_range_km, est_battery_range_km,
               rated_battery_range_km, battery_level,
               usable_battery_level, outside_temp, inside_temp,
               tpms_pressure_fl, tpms_pressure_fr,
               tpms_pressure_rl, tpms_pressure_rr
          FROM positions
         WHERE date >= now() - interval '5 years'
         ORDER BY car_id, date_trunc('day', date), date DESC
         LIMIT 20000`)
    ]);

    const settings = settingsQ.rows[0] || {};
    const cars = [];
    for (const r of carsQ.rows) {
      const efficiency = num(r.efficiency);
      const [aux, cons90] = await Promise.all([
        batteryAux(query, r.id, efficiency, r),
        consumption(query, r.id, 90)
      ]);
      cars.push({
        id: r.id, eid: r.eid, vid: r.vid, vin: r.vin,
        name: r.name || r.marketing_name || ('Model ' + (r.model || '')),
        model: r.model, marketingName: r.marketing_name,
        trimBadging: r.trim_badging, exteriorColor: r.exterior_color,
        wheelType: r.wheel_type, spoilerType: r.spoiler_type,
        displayPriority: num(r.display_priority),
        efficiency,
        carSettings: {
          suspendMin: num(r.suspend_min),
          suspendAfterIdleMin: num(r.suspend_after_idle_min),
          reqNotUnlocked: r.req_not_unlocked,
          freeSupercharging: r.free_supercharging,
          useStreamingApi: r.use_streaming_api,
          enabled: r.enabled, lfpBattery: r.lfp_battery
        },
        firmware: r.firmware || null,
        currentState: r.current_state || null,
        stateSince: r.state_since,
        stateUntil: r.state_until || null,
        lastPlace: r.last_place || null,
        // Last-known values from the latest positions row.
        latest: r.seen_at ? {
          date: r.seen_at, latitude: num(r.latitude),
          longitude: num(r.longitude), elevation: num(r.elevation),
          speed: num(r.speed), power: num(r.power),
          odometerKm: num(r.odometer),
          idealRangeKm: num(r.ideal_battery_range_km),
          estRangeKm: num(r.est_battery_range_km),
          ratedRangeKm: num(r.rated_battery_range_km),
          batteryLevel: num(r.battery_level),
          usableBatteryLevel: num(r.usable_battery_level),
          batteryHeater: r.battery_heater,
          batteryHeaterOn: r.battery_heater_on,
          outsideTempC: num(r.outside_temp),
          insideTempC: num(r.inside_temp),
          fanStatus: num(r.fan_status),
          driverTempSettingC: num(r.driver_temp_setting),
          passengerTempSettingC: num(r.passenger_temp_setting),
          isClimateOn: r.is_climate_on,
          isRearDefrosterOn: r.is_rear_defroster_on,
          isFrontDefrosterOn: r.is_front_defroster_on,
          tpmsBar: [num(r.tpms_pressure_fl), num(r.tpms_pressure_fr),
                    num(r.tpms_pressure_rl), num(r.tpms_pressure_rr)]
        } : null,
        aux, consumption90: cons90
      });
    }

    return { status: 200, body: {
      source: 'postgres',
      settings: {
        unitOfLength: settings.unit_of_length || 'km',
        unitOfTemperature: settings.unit_of_temperature || 'C',
        unitOfPressure: settings.unit_of_pressure || 'bar',
        preferredRange: settings.preferred_range || 'rated',
        baseUrl: settings.base_url, grafanaUrl: settings.grafana_url,
        language: settings.language || 'en',
        themeMode: settings.theme_mode || 'system'
      },
      cars,
      drives: compactRows(drivesQ.rows.map(r => ({
        id: r.id, carId: r.car_id,
        startISO: r.start_date, endISO: r.end_date,
        startAddressId: r.start_address_id,
        endAddressId: r.end_address_id,
        startPlace: r.start_place, endPlace: r.end_place,
        startCity: r.start_city, endCity: r.end_city,
        endState: r.end_state, endCountry: r.end_country,
        startLat: num(r.start_lat), startLng: num(r.start_lng),
        endLat: num(r.end_lat), endLng: num(r.end_lng),
        distanceKm: num(r.distance), durationMin: num(r.duration_min),
        speedMaxKmh: num(r.speed_max),
        powerMaxKw: num(r.power_max), powerMinKw: num(r.power_min),
        outsideTempAvgC: num(r.outside_temp_avg),
        insideTempAvgC: num(r.inside_temp_avg),
        startIdealRangeKm: num(r.start_ideal_range_km),
        endIdealRangeKm: num(r.end_ideal_range_km),
        startRatedRangeKm: num(r.start_rated_range_km),
        endRatedRangeKm: num(r.end_rated_range_km),
        startKm: num(r.start_km), endKm: num(r.end_km),
        ascentM: num(r.ascent), descentM: num(r.descent),
        socStart: num(r.start_soc), socEnd: num(r.end_soc)
      }))),
      charges: compactRows(chargesQ.rows.map(r => ({
        id: r.id, carId: r.car_id,
        addressId: r.address_id, geofenceId: r.geofence_id,
        startISO: r.start_date, endISO: r.end_date,
        place: r.place, city: r.city, state: r.state,
        country: r.country,
        latitude: num(r.latitude) != null ? num(r.latitude)
          : num(r.geofence_lat),
        longitude: num(r.longitude) != null ? num(r.longitude)
          : num(r.geofence_lng),
        energyAddedKwh: num(r.charge_energy_added),
        energyUsedKwh: num(r.charge_energy_used),
        startIdealRangeKm: num(r.start_ideal_range_km),
        endIdealRangeKm: num(r.end_ideal_range_km),
        startRatedRangeKm: num(r.start_rated_range_km),
        endRatedRangeKm: num(r.end_rated_range_km),
        socStart: num(r.start_battery_level),
        socEnd: num(r.end_battery_level),
        durationMin: num(r.duration_min),
        outsideTempAvgC: num(r.outside_temp_avg),
        cost: num(r.cost),
        chargerPhases: num(r.charger_phases_mode),
        maxPowerKw: num(r.max_power),
        fastChargerBrand: r.fast_charger_brand,
        fastChargerType: r.fast_charger_type,
        connChargeCable: r.conn_charge_cable
      }))),
      states: compactRows(statesQ.rows.map(r => ({
        carId: r.car_id, state: r.state,
        startISO: r.start_date, endISO: r.end_date
      }))),
      updates: compactRows(updatesQ.rows.map(r => ({
        carId: r.car_id, startISO: r.start_date,
        endISO: r.end_date, version: r.version
      }))),
      geofences: compactRows(geofencesQ.rows.map(r => ({
        id: r.id, name: r.name, latitude: num(r.latitude),
        longitude: num(r.longitude), radiusM: num(r.radius),
        billingType: r.billing_type,
        costPerUnit: num(r.cost_per_unit),
        sessionFee: num(r.session_fee)
      }))),
      addresses: compactRows(addressesQ.rows.map(r => ({
        id: r.id, displayName: r.display_name,
        latitude: num(r.latitude), longitude: num(r.longitude),
        houseNumber: r.house_number, road: r.road,
        city: r.city, state: r.state, country: r.country
      }))),
      positionsDaily: compactRows(positionsQ.rows.map(r => ({
        carId: r.car_id, date: r.date,
        latitude: num(r.latitude), longitude: num(r.longitude),
        elevationM: num(r.elevation), odometerKm: num(r.odometer),
        idealRangeKm: num(r.ideal_battery_range_km),
        ratedRangeKm: num(r.rated_battery_range_km),
        batteryLevel: num(r.battery_level),
        usableBatteryLevel: num(r.usable_battery_level),
        outsideTempC: num(r.outside_temp),
        insideTempC: num(r.inside_temp),
        tpmsBar: [num(r.tpms_pressure_fl), num(r.tpms_pressure_fr),
                  num(r.tpms_pressure_rl), num(r.tpms_pressure_rr)]
      })))
    } };
  } catch (err) {
    console.error(err);
    return { status: 500, body: { error: err.message } };
  }
}

// Per-drive positions (Drive Details): speed/power/elevation/temps/
// TPMS. Regen is integrated client-side from negative power.
export async function liveDrivePositions(query, req={}) {
    try {
    const q = await query(`
      SELECT p.id, p.date, p.latitude, p.longitude, p.elevation,
             p.speed, p.power, p.odometer, p.ideal_battery_range_km,
             p.est_battery_range_km, p.rated_battery_range_km,
             p.battery_level, p.usable_battery_level,
             p.outside_temp, p.inside_temp, p.fan_status,
             p.is_climate_on, p.tpms_pressure_fl, p.tpms_pressure_fr,
             p.tpms_pressure_rl, p.tpms_pressure_rr
        FROM positions p
       WHERE p.drive_id = $1
       ORDER BY p.date
       LIMIT 5000`, [req.id]);
    return { status: 200, body: { points: downsample(compactRows(q.rows.map(r => ({
      date: r.date, latitude: num(r.latitude),
      longitude: num(r.longitude), elevationM: num(r.elevation),
      speedKmh: num(r.speed), powerKw: num(r.power),
      odometerKm: num(r.odometer),
      idealRangeKm: num(r.ideal_battery_range_km),
      ratedRangeKm: num(r.rated_battery_range_km),
      batteryLevel: num(r.battery_level),
      usableBatteryLevel: num(r.usable_battery_level),
      outsideTempC: num(r.outside_temp),
      insideTempC: num(r.inside_temp),
      tpmsBar: [num(r.tpms_pressure_fl), num(r.tpms_pressure_fr),
                num(r.tpms_pressure_rl), num(r.tpms_pressure_rr)]
    })))) } };
  } catch (err) {
    console.error(err);
    return { status: 500, body: { error: err.message } };
  }
}

// Per-session charge curve (Charge Details).
export async function liveChargeCurve(query, req={}) {
    try {
    const q = await query(`
      SELECT id, date, battery_level, usable_battery_level,
             charge_energy_added, charger_actual_current,
             charger_pilot_current, charger_phases, charger_power,
             charger_voltage, conn_charge_cable, fast_charger_present,
             fast_charger_brand, fast_charger_type,
             ideal_battery_range_km, rated_battery_range_km,
             battery_heater, battery_heater_on,
             battery_heater_no_power, outside_temp
        FROM charges
       WHERE charging_process_id = $1
       ORDER BY date
       LIMIT 5000`, [req.id]);
    return { status: 200, body: { points: downsample(compactRows(q.rows.map(r => ({
      date: r.date, batteryLevel: num(r.battery_level),
      usableBatteryLevel: num(r.usable_battery_level),
      energyAddedKwh: num(r.charge_energy_added),
      chargerActualCurrent: num(r.charger_actual_current),
      chargerPilotCurrent: num(r.charger_pilot_current),
      chargerPhases: num(r.charger_phases),
      chargerPowerKw: num(r.charger_power),
      chargerVoltage: num(r.charger_voltage),
      connChargeCable: r.conn_charge_cable,
      fastChargerPresent: r.fast_charger_present,
      fastChargerBrand: r.fast_charger_brand,
      fastChargerType: r.fast_charger_type,
      idealRangeKm: num(r.ideal_battery_range_km),
      ratedRangeKm: num(r.rated_battery_range_km),
      batteryHeater: r.battery_heater,
      batteryHeaterOn: r.battery_heater_on,
      outsideTempC: num(r.outside_temp)
    })))) } };
  } catch (err) {
    console.error(err);
    return { status: 500, body: { error: err.message } };
  }
}

// DC charging curve: average kW by state of charge across all DC
// sessions (charger_phases NULL/0), as in Charging Stats.
export async function liveChargingCurve(query, req={}) {
    try {
    const q = await query(`
      SELECT ch.battery_level AS soc,
             AVG(ch.charger_power) AS avg_kw,
             COUNT(*) AS samples
        FROM charges ch
        JOIN charging_processes cp ON cp.id = ch.charging_process_id
       WHERE cp.car_id = $1
         AND (ch.charger_phases IS NULL OR ch.charger_phases = 0)
         AND ch.charger_power > 0
       GROUP BY ch.battery_level
       ORDER BY ch.battery_level`, [req.carId]);
    return { status: 200, body: { curve: q.rows.map(r => ({
      soc: num(r.soc), avgKw: num(r.avg_kw), samples: num(r.samples)
    })) } };
  } catch (err) {
    console.error(err);
    return { status: 500, body: { error: err.message } };
  }
}

// Intraday positions for Charge Level / Temperatures / Overview,
// always time-bounded and downsampled to ~15-minute buckets.
export async function livePositions(query, req={}) {
    const days = Math.min(Math.max(Number(req.days) || 14, 1), 365);
  try {
    const q = await query(`
      SELECT DISTINCT ON (date_trunc('hour', date)
                          + (EXTRACT(minute FROM date)::int / 15)
                            * interval '15 minutes')
             date, battery_level, usable_battery_level,
             rated_battery_range_km, ideal_battery_range_km,
             odometer, outside_temp, inside_temp, elevation,
             latitude, longitude
        FROM positions
       WHERE car_id = $1
         AND date >= now() - ($2 || ' days')::interval
       ORDER BY date_trunc('hour', date)
                + (EXTRACT(minute FROM date)::int / 15)
                  * interval '15 minutes', date DESC
       LIMIT 20000`, [req.carId, String(days)]);
    return { status: 200, body: { points: downsample(compactRows(q.rows.map(r => ({
      date: r.date, batteryLevel: num(r.battery_level),
      usableBatteryLevel: num(r.usable_battery_level),
      ratedRangeKm: num(r.rated_battery_range_km),
      idealRangeKm: num(r.ideal_battery_range_km),
      odometerKm: num(r.odometer),
      outsideTempC: num(r.outside_temp),
      insideTempC: num(r.inside_temp),
      elevationM: num(r.elevation),
      latitude: num(r.latitude), longitude: num(r.longitude)
    })))) } };
  } catch (err) {
    console.error(err);
    return { status: 500, body: { error: err.message } };
  }
}


// ---- Mock payloads (exact shapes; source:"mock" so the frontend
// keeps its richer built-in mock dataset and never shows these as live) ----
const iso = (daysAgo, hour = 12) => new Date(Date.UTC(2026, 11, 11 - daysAgo, hour)).toISOString();
export function mockBootstrap() { const b=mockBootstrapRaw();
  for(const k of ['drives','charges','states','updates','geofences','addresses','positionsDaily']) b[k]=compactRows(b[k]);
  return b; }
function mockBootstrapRaw() {
  const car = (id, name, model, odo) => ({
    id, eid: null, vid: null, vin: null, name, model, marketingName: name,
    trimBadging: null, exteriorColor: null, wheelType: null, spoilerType: null,
    displayPriority: id, efficiency: 0.16,
    carSettings: { suspendMin: 21, suspendAfterIdleMin: 15, reqNotUnlocked: true,
      freeSupercharging: false, useStreamingApi: true, enabled: true, lfpBattery: false },
    firmware: "2026.44.1", currentState: "asleep", stateSince: iso(0, 8), lastPlace: "Home",
    latest: { date: iso(0, 8), latitude: 37.8, longitude: -122.0, elevation: 100,
      speed: 0, power: 0, odometerKm: odo, idealRangeKm: 380, estRangeKm: 350,
      ratedRangeKm: 365, batteryLevel: 72, usableBatteryLevel: 72,
      batteryHeater: false, batteryHeaterOn: false, outsideTempC: 14, insideTempC: 19,
      fanStatus: 0, driverTempSettingC: 21, passengerTempSettingC: 21,
      isClimateOn: false, isRearDefrosterOn: false, isFrontDefrosterOn: false,
      tpmsBar: [2.9, 2.9, 2.9, 2.9] },
    aux: { maxRangeNewKm: 500, currentRangeKm: 480, usableNewKwh: 80,
      currentCapacityKwh: 76.8, degradationPct: 4, ratedEfficiencyKwhKm: 0.16,
      customKwhNew: null, customMaxRangeKm: null, samples: 100 },
    consumption90: { days: 90, distanceKm: 4000, netKwh: 640, grossKwh: 700,
      chargedKwh: 690, netKwhPer100Km: 16, grossKwhPer100Km: 17.5 },
  });
  return { source: "mock", mock: true,
    settings: { unitOfLength: "mi", unitOfTemperature: "F", unitOfPressure: "psi",
      preferredRange: "rated", baseUrl: null, grafanaUrl: null, language: "en", themeMode: "system" },
    cars: [car(1, "Model S", "S", 88740), car(2, "Model Y", "Y", 32100)],
    drives: Array.from({ length: 10 }, (_, i) => ({
      id: i + 1, carId: 1, startISO: iso(i, 9), endISO: iso(i, 10),
      startPositionId: null, endPositionId: null, startAddressId: 1, endAddressId: 2,
      startGeofenceId: 1, endGeofenceId: null, startPlace: "Home", endPlace: "Destination",
      startCity: null, endCity: null, startState: null, endState: null,
      startCountry: null, endCountry: null, startLat: 37.8, startLng: -122.0,
      endLat: 37.9, endLng: -122.1, distanceKm: 32, durationMin: 45,
      speedMaxKmh: 105, powerMaxKw: 180, powerMinKw: -60,
      outsideTempAvgC: 14, insideTempAvgC: 21,
      startIdealRangeKm: 400, endIdealRangeKm: 365,
      startRatedRangeKm: 385, endRatedRangeKm: 350,
      startKm: 88708, endKm: 88740, ascentM: 120, descentM: 110, socStart: 76, socEnd: 70 })),
    charges: Array.from({ length: 8 }, (_, i) => ({
      id: i + 1, carId: 1, positionId: null, addressId: 1, geofenceId: 1,
      startISO: iso(i * 3, 22), endISO: iso(i * 3, 23), place: "Home",
      city: null, state: null, country: null, latitude: 37.8, longitude: -122.0,
      energyAddedKwh: 30, energyUsedKwh: 32,
      startIdealRangeKm: 220, endIdealRangeKm: 420,
      startRatedRangeKm: 210, endRatedRangeKm: 405,
      socStart: 42, socEnd: 81, durationMin: 55, outsideTempAvgC: 12,
      cost: 4.5, chargerPhases: 1, maxPowerKw: 11.5,
      fastChargerPresent: false, fastChargerBrand: null,
      fastChargerType: null, connChargeCable: "IEC" })),
    states: [{ id: 1, carId: 1, state: "asleep", startISO: iso(0, 8), endISO: null }],
    updates: [{ id: 1, carId: 1, startISO: iso(20), endISO: iso(20, 13), version: "2026.44.1" }],
    geofences: [{ id: 1, name: "Home", latitude: 37.8, longitude: -122.0, radiusM: 100,
      billingType: "per_kwh", costPerUnit: 0.15, sessionFee: 0 }],
    addresses: [{ id: 1, displayName: "Home", osmId: null, osmType: null,
      latitude: 37.8, longitude: -122.0, name: "Home", houseNumber: null, road: null,
      neighbourhood: null, city: null, county: null, postcode: null, state: null,
      stateDistrict: null, country: null }],
    positionsDaily: Array.from({ length: 30 }, (_, i) => ({
      carId: 1, date: iso(29 - i), latitude: 37.8, longitude: -122.0, elevationM: 100,
      odometerKm: 88000 + i * 25, idealRangeKm: 380, estRangeKm: 350, ratedRangeKm: 365,
      batteryLevel: 72, usableBatteryLevel: 72, outsideTempC: 14, insideTempC: 19,
      tpmsBar: [2.9, 2.9, 2.9, 2.9] })),
  };
}
export const mockDrivePositions = () => ({ source: "mock", points:
  Array.from({ length: 20 }, (_, i) => ({ date: iso(0, 9), latitude: 37.8 + i * 0.005,
    longitude: -122.0 - i * 0.005, elevationM: 100 + i * 3, speedKmh: 60,
    powerKw: 25, odometerKm: 88708 + i * 1.6, idealRangeKm: 400 - i * 1.8,
    ratedRangeKm: 385 - i * 1.8, batteryLevel: 76 - i * 0.3,
    usableBatteryLevel: 76 - i * 0.3, outsideTempC: 14, insideTempC: 21,
    tpmsBar: [2.9, 2.9, 2.9, 2.9] })) });
export const mockChargeCurve = () => ({ source: "mock", points:
  Array.from({ length: 20 }, (_, i) => ({ date: iso(0, 22), batteryLevel: 42 + i * 2,
    usableBatteryLevel: 42 + i * 2, energyAddedKwh: i * 1.5,
    chargerActualCurrent: 48, chargerPilotCurrent: 48, chargerPhases: 1,
    chargerPowerKw: 11.5, chargerVoltage: 240, connChargeCable: "IEC",
    fastChargerPresent: false, fastChargerBrand: null, fastChargerType: null,
    idealRangeKm: 220 + i * 10, ratedRangeKm: 210 + i * 10,
    batteryHeater: false, batteryHeaterOn: false, outsideTempC: 12 })) });
export const mockChargingCurve = () => ({ source: "mock", curve:
  Array.from({ length: 19 }, (_, i) => { const soc = 5 + i * 5;
    return { soc, avgKw: Math.round(250 * Math.exp(-soc / 45) + 20), samples: 50 }; }) });
export const mockPositions = (days = 14) => ({ source: "mock", points:
  Array.from({ length: Math.min(days, 30) * 4 }, (_, i) => ({ date: iso(Math.floor(i / 4), 6 + (i % 4) * 4),
    batteryLevel: 60 + (i % 4) * 8, usableBatteryLevel: 60 + (i % 4) * 8,
    ratedRangeKm: 300 + (i % 4) * 40, idealRangeKm: 315 + (i % 4) * 42,
    odometerKm: 88740 - i * 10, outsideTempC: 14, insideTempC: 19,
    elevationM: 100, latitude: 37.8, longitude: -122.0 })) });
