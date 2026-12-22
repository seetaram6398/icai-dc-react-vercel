const { query } = require('../config/db');

// Spelling variants used by the ICAI member service and older records.
const STATE_ALIASES = {
  'ORISSA': 'ODISHA',
  'PONDICHERRY': 'PUDUCHERRY',
  'UTTARANCHAL': 'UTTARAKHAND',
  'NCT OF DELHI': 'DELHI',
  'DELHI NCR': 'DELHI',
  'ANDAMAN AND NICOBAR ISLANDS': 'ANDAMAN AND NICOBAR',
  'ANDAMAN AND NICOBAR ISLAND': 'ANDAMAN AND NICOBAR',
  'DADRA AND NAGAR HAVELI': 'DADRA AND NAGAR HAVELI AND DAMAN AND DIU',
  'DAMAN AND DIU': 'DADRA AND NAGAR HAVELI AND DAMAN AND DIU',
  'JAMMU AND KASHMIR STATE': 'JAMMU AND KASHMIR',
};

const CITY_ALIASES = {
  'BANGALORE': ['BENGALURU', 'BENGALURU URBAN'],
  'BENGALURU': ['BENGALURU URBAN'],
  'BOMBAY': ['MUMBAI', 'MUMBAI CITY'],
  'MUMBAI': ['MUMBAI CITY'],
  'CALCUTTA': ['KOLKATA'],
  'MADRAS': ['CHENNAI'],
  'TRIVANDRUM': ['THIRUVANANTHAPURAM'],
  'COCHIN': ['KOCHI'],
  'BARODA': ['VADODARA'],
  'GURGAON': ['GURUGRAM'],
  'PONDICHERRY': ['PUDUCHERRY'],
  'NEW DELHI': ['DELHI'],
};

function normalizePlace(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/&/g, ' AND ')
    .replace(/[.,\-_/()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cityCandidates(cityName) {
  const key = normalizePlace(cityName);
  if (!key) return [];
  return [...new Set([key, ...(CITY_ALIASES[key] || [])])];
}

/**
 * Resolve a state/city name pair (as returned by the ICAI member lookup) to
 * master IDs so the complaint form's Professional State/City dropdowns can be
 * preselected. If the city is inactive or missing from tbl_CityMaster, it is
 * reactivated / added under the resolved state so the member's actual city is
 * available as a valid selection and prints correctly in Form I.
 */
async function resolvePlace(stateName, cityName) {
  const states = await query('SELECT StateID, StateName, Region FROM tbl_StateMaster');
  const stateKey = normalizePlace(stateName);
  const canonicalState = STATE_ALIASES[stateKey] || stateKey;
  let state = states.find((s) => normalizePlace(s.StateName) === canonicalState)
    || states.find((s) => STATE_ALIASES[normalizePlace(s.StateName)] === canonicalState);
  if (!state && canonicalState) {
    const partial = states.filter((s) => {
      const label = normalizePlace(s.StateName);
      return label.startsWith(canonicalState) || canonicalState.startsWith(label);
    });
    if (partial.length === 1) state = partial[0];
  }
  if (!state) {
    return { stateId: '', stateName: String(stateName || '').trim(), cityId: '', cityName: String(cityName || '').trim() };
  }

  const stateLabel = String(state.StateName || '').trim();
  const stateId = Number(state.StateID);
  const candidates = cityCandidates(cityName);
  if (!candidates.length) {
    return { stateId: String(stateId), stateName: stateLabel, cityId: '', cityName: '' };
  }

  const cities = await query(
    'SELECT CityID, CityName, StateID, IsActive FROM tbl_CityMaster WHERE StateID=@stateId',
    { stateId }
  );
  // Prefer the exact ICAI city name (active first, then reactivate an inactive
  // exact match) before falling back to spelling aliases.
  let city = null;
  for (const candidate of candidates) {
    city = cities.find((c) => Number(c.IsActive) === 1 && normalizePlace(c.CityName) === candidate)
      || cities.find((c) => normalizePlace(c.CityName) === candidate);
    if (city) break;
  }
  if (city && Number(city.IsActive) !== 1) {
    await query('UPDATE tbl_CityMaster SET IsActive=1 WHERE CityID=@cityId', { cityId: city.CityID });
    city.IsActive = 1;
  }
  if (!city) {
    const displayCity = String(cityName || '').trim();
    const inserted = await query(
      `INSERT INTO tbl_CityMaster (CityName, StateID, Region, IsActive)
       OUTPUT INSERTED.CityID
       VALUES (@cityName, @stateId, @region, 1)`,
      { cityName: displayCity, stateId, region: state.Region || null }
    );
    city = { CityID: inserted[0]?.CityID, CityName: displayCity, IsActive: 1 };
  }

  return {
    stateId: String(stateId),
    stateName: stateLabel,
    cityId: String(city.CityID),
    cityName: String(city.CityName || '').trim(),
  };
}

module.exports = { resolvePlace };
