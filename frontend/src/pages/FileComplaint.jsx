import { useEffect, useState, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import api from '../api/client';
import { uploadFile } from '../api/upload';
import { useAuth } from '../context/AuthContext';
import { usePopups } from '../components/Popup';
import {
  isValidEmail, sanitizeDigits, isValidMobile, isValidPincode, isValidStdCode,
  isValidLandline, isValidPan, isValidGstin,
  sanitizeAlphaNumUpper, sanitizeUpper, isValidName, isValidFirmName,
  isFutureDate, isDateRangeOk,
} from '../utils/validators';
import { regionForState } from '../utils/region';
import './Reports.css';

const CCODES = ['91', '1', '44', '61', '971', '966', '65', '977', '880', '94', '92'];
const GOV_COMP_TYPE_LABELS = ['Central Goverment', 'State Goverment', 'Regulatory Authority', 'Statutory Authority', 'Regulatory Agency'];
const NOT_KNOWN_SCHEDULE = 'NOT_KNOWN';
const HARD_COPY_DISCLAIMER = 'Any complaint filed online shall be valid only upon submission of the duly signed physical complaint, together with supporting documents in triplicate. Failing such submission, the complaint shall not be processed further.';
const MAX_DOC_BYTES = 150 * 1024 * 1024;
const SIGNATURE_MAX_MB = 5;
const IDENTITY_TYPES = [
  { value: 'PAN', label: 'PAN Card' },
  { value: 'AADHAAR', label: 'Aadhaar Card' },
  { value: 'VOTER_ID', label: 'Voter ID Card' },
  { value: 'PASSPORT', label: 'Passport' },
  { value: 'DRIVING_LICENCE', label: 'Driving Licence' },
  { value: 'OTHER', label: 'Other Government ID' },
];

function identityTypeLabel(type) {
  return IDENTITY_TYPES.find((t) => t.value === type)?.label || 'Identity Proof';
}

function validateIdentityNumber(type, value) {
  const v = String(value || '').trim();
  if (!v) return 'Please enter Identity Number';
  if (type === 'PAN') {
    return isValidPan(v) ? null : 'Please enter a valid PAN No (e.g., AAAPA1234A)';
  }
  if (type === 'AADHAAR') {
    return /^\d{12}$/.test(v) ? null : 'Please enter a valid 12-digit Aadhaar No';
  }
  if (type === 'VOTER_ID') {
    return /^[A-Za-z0-9]{6,20}$/.test(v.toUpperCase()) ? null : 'Please enter a valid Voter ID No';
  }
  if (type === 'PASSPORT') {
    return /^[A-Za-z0-9]{6,12}$/.test(v.toUpperCase()) ? null : 'Please enter a valid Passport No';
  }
  if (type === 'DRIVING_LICENCE') {
    return /^[A-Za-z0-9\-\/]{6,20}$/.test(v.toUpperCase()) ? null : 'Please enter a valid Driving Licence No';
  }
  return /^[A-Za-z0-9\-\/ ]{4,30}$/.test(v) ? null : 'Please enter a valid Identity Number';
}

// The schedule master also contains a legacy "Not Known" row (ScheduleID 4)
// whose Part/Item options do not work. The working "Not Known" option is the
// dedicated NOT_KNOWN_SCHEDULE choice, so exclude the master row.
function isNotKnownScheduleLabel(label) {
  return String(label || '').trim().toUpperCase().replace(/\s+/g, ' ') === 'NOT KNOWN';
}

const emptyForm = {
  compTypeId: '',
  formType: 'A',
  name: '', email: '', countryCode: '91', mobile: '', stdCode: '', landlineNo: '',
  address: '', area: '', landmark: '', stateId: '', cityId: '', pincode: '', aadharNo: '',
  compMembershipNo: '',
  aadharPhoto: '', complaintantSignature: '', signedFormICopy: '', complainantRegion: '',
  identityType: '',
  salutation: '', relationName: '',
  isFirm: false, firmNo: '', nameOfFirm: '', firmProfAddress: '', firmCommAddress: '',
  firmProfStateId: '', firmProfCityId: '',
  resType: 'member', resRegistrationNo: '', resName: '', resCountryCode: '91',
  resMobile: '', resStdCode: '', resLandlineNo: '', resEmail: '',
  resProfessionalAddress: '', resCommunicationAddress: '',
  resStateId: '', resCityId: '', resStateName: '', resCityName: '',
  resRStateName: '', resRCityName: '', resRegion: '', resComRegion: '',
  regulatorName: '', regulatorDesignation: '', regulatorId: '', regulatorAttachment: '',
  briefStatement: '', briefAttachment: '', particularMisconduct: '', misconductAttachment: '',
  paymentMode: '', paymentDate: '', transRefNo: '', gstinNo: '', instrumentNo: '',
  instrumentDate: '', taxableAmount: '2950', taxRate: '18',
  gstType: 'CGST&SGST',
  natureOfAllegation: '',
  verificationDate: '', verificationTime: '', verificationPlace: '',
  isChkSameAddress: false, isAnswerable: '0',
};

// Fetch an uploaded /documents/<relPath> file through the authenticated backend proxy
// and expose it as a blob URL so it renders in <img> tags (browser can't send the Bearer header).
function useAuthImage(path) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!path) { setUrl(''); return; }
    if (path.startsWith('blob:') || path.startsWith('data:') || path.startsWith('http')) {
      setUrl(path);
      return;
    }
    let cancelled = false;
    const token = localStorage.getItem('icai_token');
    fetch(`/documents/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => {
        if (cancelled || !blob) return;
        const objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
        return objectUrl;
      })
      .then((objectUrl) => {
        if (cancelled && objectUrl) URL.revokeObjectURL(objectUrl);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [path]);
  return url;
}

function ImagePreview({ src, placeholder, width = 96, height = 96, onRemove }) {
  const url = useAuthImage(src);
  return (
    <div className="d-inline-block position-relative mt-2" style={{ width, height }}>
      {url ? (
        <img
          src={url}
          alt="preview"
          className="border rounded"
          style={{ width, height, objectFit: 'cover' }}
        />
      ) : (
        <div
          className="border rounded bg-light d-flex align-items-center justify-content-center text-muted"
          style={{ width, height, fontSize: 11 }}
        >
          <i className="bi bi-image me-1"></i>{placeholder || 'No image'}
        </div>
      )}
      {onRemove && (
        <button
          type="button"
          className="btn btn-danger btn-sm position-absolute top-0 end-0 m-n1 shadow"
          style={{ borderRadius: '50%', width: 22, height: 22, lineHeight: 1, padding: 0 }}
          onClick={onRemove}
          title="Remove"
        >
          <i className="bi bi-x" />
        </button>
      )}
    </div>
  );
}

function FileUploadInput({ label, hint, accept, sizeMB = 15, onUpload, onUploadMany, multiple = false, current, required, preview, type = 'other' }) {
  const [busy, setBusy] = useState(false);
  const [objUrl, setObjUrl] = useState('');
  const popup = usePopups();
  useEffect(() => () => { if (objUrl) URL.revokeObjectURL(objUrl); }, [objUrl]);
  const validateFile = (f) => {
    if (accept && !accept.split(',').some((a) => f.name.toLowerCase().endsWith(a.trim()))) {
      popup.warning(`Only ${accept} files allowed`);
      return false;
    }
    if (f.size > sizeMB * 1024 * 1024) {
      const limit = sizeMB && sizeMB < 1 ? `${Math.round(sizeMB * 1024)}kb` : `${sizeMB}MB`;
      popup.warning(`File size should be less than ${limit}`);
      return false;
    }
    return true;
  };
  const handle = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    if (!files.every(validateFile)) return;
    if (multiple) {
      setBusy(true);
      try {
        const uploaded = [];
        for (const f of files) {
          const data = await uploadFile(f, type);
          uploaded.push({ path: data.relativePath || data.path, name: f.name, size: f.size });
        }
        onUploadMany(uploaded);
      } catch (ex) {
        popup.error('Upload failed');
      } finally {
        setBusy(false);
        e.target.value = '';
      }
      return;
    }
    const f = files[0];
    if (preview) setObjUrl(URL.createObjectURL(f));
    setBusy(true);
    try {
      const data = await uploadFile(f, type);
      onUpload(data.relativePath || data.path, f.name, f.size);
    } catch (ex) {
      popup.error('Upload failed');
      setObjUrl('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <label className="form-label fw-semibold mb-1">{label}{required && <span className="req-asterisk"> *</span>}</label>
      {hint && <div className="small text-muted mb-1" style={{ fontSize: 11, whiteSpace: 'pre-line' }}>{hint}</div>}
      <input type="file" className="form-control form-control-sm" accept={accept} multiple={multiple} onChange={handle} disabled={busy} />
      {busy && <small className="text-muted">Uploading...</small>}
      {(objUrl || current) && preview && (
        <ImagePreview
          src={objUrl || current}
          placeholder={objUrl || current ? '' : 'Upload'}
          onRemove={objUrl ? () => { setObjUrl(''); URL.revokeObjectURL(objUrl); onUpload(''); } : undefined}
        />
      )}
      {!preview && current && <small className="text-success d-block"><i className="bi bi-check-circle"></i> Uploaded</small>}
    </div>
  );
}

const IMAGE_HINT = "(File Size should be less than 500kb ) (.png, .jpg, .jpeg file format supported)";
const PDF_HINT = "(File Size should be less than 10 MB ) (.pdf file format supported)\n(In case of document in vernacular/national language, Kindly submit a duly certified true english translation of the same.)";
const DOC_HINT = "(Each file should be less than 15 MB; up to 150 MB can be uploaded here. Larger sets can be added later through the Additional Document option)(.pdf file format supported)\n(In case of document in vernacular/national language, Kindly submit a duly certified true english translation of the same.)";

function toDateInput(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function currentTimeText(d = new Date()) {
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
}

function verificationParts(v) {
  const d = v ? new Date(`${v}T00:00:00`) : null;
  if (!d || Number.isNaN(d.getTime())) {
    return { day: '____', month: '________', year: '____' };
  }
  return {
    day: String(d.getDate()).padStart(2, '0'),
    month: d.toLocaleDateString('en-GB', { month: 'long' }),
    year: String(d.getFullYear()),
  };
}

export default function FileComplaint({ informationMode = false }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const editId = searchParams.get('edit') || '';
  const isEdit = !!editId;
  const isGovEmp = Number(user?.IsGovEmp) === 1;
  const isDD = Number(user?.UserType) === 4;
  // Sub SO (UserType 14) files an offline complaint on behalf of a complainant.
  // The complainant fields are entered here; on submit a complainant login is
  // created and the case is forwarded to the SO for the normal flow.
  const isSubSO = Number(user?.UserType) === 14;
  const isInformant = informationMode || Number(user?.UserType) === 15;
  // End-user (public) complaints filed through this page are always recorded as
  // Form I (the legacy ?type=A link). Only the DD "Suo Moto" flow keeps Form A.
  const formType = isDD ? 'A' : 'I';

  // Firm accounts only manage answerable members / case assignment; they must
  // not file new complaints. Editing an existing complaint remains allowed.
  useEffect(() => {
    if (Number(user?.IsFirmUser) === 1 && !isEdit) {
      navigate('/my-complaints', { replace: true });
    }
  }, [user?.IsFirmUser, isEdit, navigate]);

  const [form, setForm] = useState(() => ({
    ...emptyForm,
    formType,
    verificationDate: toDateInput(new Date()),
    verificationTime: currentTimeText(),
  }));
  const [states, setStates] = useState([]);
  const [cities, setCities] = useState([]);
  const [commStates, setCommStates] = useState([]);
  const [commCities, setCommCities] = useState([]);
  const [profStates, setProfStates] = useState([]);
  const [profCities, setProfCities] = useState([]);
  const [compTypes, setCompTypes] = useState([]);
  // Kept from the API when editing so the organisation fields stay available
  // even if the current user's complaint-type list does not include this type.
  const [loadedCompTypeName, setLoadedCompTypeName] = useState('');
  const [paymentModes, setPaymentModes] = useState([]);
  const [schedules, setSchedules] = useState([]);
  const [parts, setParts] = useState([]);
  const [items, setItems] = useState([]);
  const [regulators, setRegulators] = useState([]);
  const [captcha, setCaptcha] = useState(null);
  const [captchaAnswer, setCaptchaAnswer] = useState('');
  const [memberLookupBusy, setMemberLookupBusy] = useState(false);
  const [compCaptcha, setCompCaptcha] = useState(null);
  const [compCaptchaAnswer, setCompCaptchaAnswer] = useState('');
  const [compLookupBusy, setCompLookupBusy] = useState(false);
  const [complainantIsIcaiMember, setComplainantIsIcaiMember] = useState(
    isSubSO || isInformant || !!user?.MembershipNo || !!user?.CompMembershipNo ? 'yes' : 'no'
  );
  // Preview saves the complaint as a draft (IsTemp=1). It is only considered
  // submitted, and auto-assigned to an SO, when the Submit button is pressed.
  const [isDraftComplaint, setIsDraftComplaint] = useState(searchParams.get('draft') === '1');
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(false);
  const requiresHardCopyDisclaimer = !isInformant && !isSubSO && !isDD;

  const [personName, setPersonName] = useState('');
  const [personMobile, setPersonMobile] = useState('');
  const [personEmail, setPersonEmail] = useState('');
  const [persons, setPersons] = useState([]);

  const [scheduleItem, setScheduleItem] = useState({ schedule: '', partNo: '', itemNo: '', misconductDate: '', misconductDateFrom: '', misconductDateTo: '' });
  const [scheduleList, setScheduleList] = useState([]);

  const [docName, setDocName] = useState('');
  const [docs, setDocs] = useState([]);
  const [isAudioVideo, setIsAudioVideo] = useState('0');
  const [audioVideo, setAudioVideo] = useState([]);
  const [wantsDigitalCert, setWantsDigitalCert] = useState('0');
  const [digitalEvidenceCert, setDigitalEvidenceCert] = useState('');

  const [memberRegNo, setMemberRegNo] = useState('');
  const [memAnsCaptcha, setMemAnsCaptcha] = useState(null);
  const [memAnsCaptchaAnswer, setMemAnsCaptchaAnswer] = useState('');
  const [memAnsLookupBusy, setMemAnsLookupBusy] = useState(false);
  const [memName, setMemName] = useState('');
  const [memRegNo, setMemRegNo] = useState('');
  const [memMobile, setMemMobile] = useState('');
  const [memStdCode, setMemStdCode] = useState('');
  const [memLandline, setMemLandline] = useState('');
  const [memEmail, setMemEmail] = useState('');
  const [memProAddress, setMemProAddress] = useState('');
  const [memCommAddress, setMemCommAddress] = useState('');
  const [memProState, setMemProState] = useState('');
  const [memProCity, setMemProCity] = useState('');
  const [memCommStateId, setMemCommStateId] = useState('');
  const [memCommCityId, setMemCommCityId] = useState('');
  const [memProRegion, setMemProRegion] = useState('');
  const [memCommRegion, setMemCommRegion] = useState('');
  const [memCountryCode, setMemCountryCode] = useState('91');
  const [memCommStates, setMemCommStates] = useState([]);
  const [memCommCities, setMemCommCities] = useState([]);
  const [answerableMembers, setAnswerableMembers] = useState([]);

  const [busy, setBusy] = useState(false);
  const popup = usePopups();

  const set = (k) => (e) => {
    let v = e.target.value;
    // Input-level sanitization so invalid characters never even reach state.
    if (k === 'mobile' || k === 'resMobile') v = sanitizeDigits(v, 15);
    else if (k === 'pincode') v = sanitizeDigits(v, 6);
    else if (k === 'stdCode' || k === 'resStdCode') v = sanitizeDigits(v, 4);
    else if (k === 'landlineNo' || k === 'resLandlineNo') v = sanitizeDigits(v, 8);
    else if (k === 'aadharNo') v = String(v || '').replace(/[^A-Za-z0-9\-\/ ]/g, '').toUpperCase().slice(0, 30);
    else if (k === 'compMembershipNo') v = sanitizeAlphaNumUpper(v, 20);
    else if (k === 'gstinNo') v = sanitizeUpper(v, 15);
    else if (k === 'transRefNo' || k === 'instrumentNo') v = sanitizeUpper(v, 30);
    else if (k === 'taxableAmount') v = v.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1');
    setForm({ ...form, [k]: v });
  };

  useEffect(() => {
    const load = async () => {
      try {
        const [s, pm, sc] = await Promise.all([
          api.get('/masters/3'),
          api.get('/masters/4'),
          api.get('/masters/8'),
        ]);
        setStates(s.data);
        setCommStates(s.data);
        setProfStates(s.data);
        setMemCommStates(s.data);
        setPaymentModes(pm.data);
        setSchedules((sc.data || []).filter((s) => !isNotKnownScheduleLabel(s.label)));

        // Offline (Sub SO) and information forms use the government complaint
        // types (Central/State Government, Regulatory/Statutory Authority).
        // Online complainants are filtered by their own government/non-government
        // status.
        const compTypeOption = (isSubSO || isInformant) ? 1 : (isGovEmp ? 1 : 0);
        const ct = await api.get(`/masters/2?option1=${compTypeOption}`);
        const ctData = ct.data || [];
        setCompTypes(ctData);
        setForm((prev) => {
          if (prev.compTypeId) return prev;
          if (user?.CompType) return { ...prev, compTypeId: String(user.CompType) };
          if (ctData.length === 1) return { ...prev, compTypeId: String(ctData[0].value) };
          return prev;
        });
      } catch (_) {}
    };
    load();
  }, [isGovEmp, isSubSO, isInformant, user]);

  useEffect(() => {
    if (user && !isDD && !isSubSO && !isInformant) {
      setForm((f) => {
        const stateObj = states.find((s) => String(s.value) === String(user.StateID));
        return {
          ...f,
          name: user.NameOfTheUser || '',
          email: user.Email || '',
          mobile: user.Mob || '',
          countryCode: user.CountryCode || '91',
          aadharNo: user.AadharNo || '',
          address: user.Address || '',
          area: user.Area || '',
          landmark: user.Landmark || '',
          stateId: user.StateID || '',
          cityId: user.CityID || '',
          pincode: user.Pincode != null ? String(user.Pincode).trim().replace(/\.0+$/, '') : '',
          stdCode: user.STDCode || '',
          landlineNo: user.LandlineNo || '',
          aadharPhoto: user.AadharPhoto || '',
          identityType: user.IdentityType || (user.AadharNo ? 'PAN' : ''),
          complaintantSignature: user.ComplaintantSignature || '',
          signedFormICopy: user.SignedFormICopy || '',
          regulatorName: user.NameOfOffice || '',
          regulatorDesignation: user.RegulatorDesignation || '',
          complainantRegion: regionForState(stateObj?.label, user.Region || stateObj?.Region || stateObj?.region || f.complainantRegion),
        };
      });
      if (user.StateID) {
        api.get(`/masters/7?option1=${user.StateID}`).then((r) => setCities(r.data)).catch(() => {});
      }
    }
  }, [user, isDD, isSubSO, isInformant]);

  const loadCities = useCallback(async (stateId, setter) => {
    if (!stateId) { setter([]); return; }
    try {
      const r = await api.get(`/masters/7?option1=${stateId}`);
      setter(r.data);
    } catch (_) { setter([]); }
  }, []);

  // Build the correspondence (communication) address values from the professional
  // address. "Same as Professional Address" copies professional -> correspondence.
  const correspondenceFromProfessional = (f, statesList, profCitiesList, commCitiesList) => {
    let stateId = f.firmProfStateId || '';
    let cityId = f.firmProfCityId || '';
    // Fallback for legacy/member records where professional place is stored as names only.
    if (!stateId) {
      const st = statesList.find(
        (s) => String(s.label || '').trim().toLowerCase() === String(f.resRStateName || f.resStateName || '').trim().toLowerCase()
      );
      stateId = st ? String(st.value) : (f.resStateId || '');
    }
    if (!cityId) {
      const citySource = (commCitiesList && commCitiesList.length) ? commCitiesList : (profCitiesList || []);
      const city = citySource.find(
        (c) => String(c.label || '').trim().toLowerCase() === String(f.resRCityName || f.resCityName || '').trim().toLowerCase()
      );
      cityId = city ? String(city.value) : (f.resCityId || '');
    }
    return {
      resCommunicationAddress: f.resProfessionalAddress || '',
      resStateId: stateId,
      resCityId: cityId,
      resComRegion: f.resRegion || '',
    };
  };

  // Keep the communication (correspondence) address in sync while "Same as
  // Professional Address" is enabled, including when the professional address is
  // changed after the option was selected.
  useEffect(() => {
    if (!form.isChkSameAddress) return;
    const synced = correspondenceFromProfessional(form, commStates, profCities, commCities);
    setForm((f) => {
      if (!f.isChkSameAddress) return f;
      const changed = Object.keys(synced).some((k) => String(f[k] ?? '') !== String(synced[k] ?? ''));
      return changed ? { ...f, ...synced } : f;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.isChkSameAddress, form.resProfessionalAddress, form.firmProfStateId, form.firmProfCityId,
    form.resRStateName, form.resRCityName, form.resRegion, form.resType, commStates, profCities, commCities]);

  // When "Same as Professional Address" is checked, ensure communication city
  // options are loaded for the copied state so the city dropdown can resolve.
  useEffect(() => {
    if (!form.isChkSameAddress) return;
    let stateId = '';
    if (form.resType === 'firm') {
      stateId = form.firmProfStateId;
    } else {
      const st = commStates.find(
        (s) => String(s.label || '').trim().toLowerCase() === String(form.resRStateName || form.resStateName || '').trim().toLowerCase()
      );
      stateId = st ? String(st.value) : form.resStateId;
    }
    if (stateId) loadCities(stateId, setCommCities);
  }, [form.isChkSameAddress, form.resType, form.firmProfStateId, form.resRStateName, form.resStateName, commStates, loadCities]);

  // Verification place is taken from the complainant's selected professional city.
  // Sub SO (offline submission) can enter/edit verification details manually.
  useEffect(() => {
    if (isSubSO) return;
    const label = cities.find((c) => String(c.value) === String(form.cityId))?.label || '';
    if (!label) return;
    setForm((f) => (f.verificationPlace === label ? f : { ...f, verificationPlace: label }));
  }, [cities, form.cityId, isSubSO]);

  // Resolve schedule/part/item labels (edit mode) after masters are available.
  const resolveScheduleLabels = async (scheds, masterOverride) => {
    if (!scheds || !scheds.length) return;
    let schMaster = masterOverride || schedules;
    if (!schMaster || !schMaster.length) {
      try {
        const r = await api.get('/masters/8');
        schMaster = r.data || [];
      } catch (_) { schMaster = []; }
    }
    schMaster = (schMaster || []).filter((s) => !isNotKnownScheduleLabel(s.label));
    let updated = scheds;
    for (const s of scheds) {
      if (s.schedule === NOT_KNOWN_SCHEDULE || s.isNotKnown) {
        updated = updated.map((x) => (x === s ? { ...x, scheduleName: 'Not Known', partLabel: '', itemLabel: '' } : x));
        continue;
      }
      const schLabel = schMaster.find((x) => String(x.value) === String(s.schedule))?.label || s.schedule;
      let partLabel = s.partNo;
      let itemLabel = s.itemNo;
      try {
        const pr = await api.get(`/masters/10?option1=${s.schedule}`);
        const part = (pr.data || []).find((x) => String(x.value) === String(s.partNo));
        partLabel = part ? part.label : s.partNo;
        if (s.partNo) {
          const ir = await api.get(`/masters/9?option1=${s.partNo}`);
          const item = (ir.data || []).find((x) => String(x.value) === String(s.itemNo));
          itemLabel = item ? item.label : s.itemNo;
        }
      } catch (_) {}
      updated = updated.map((x) => (x === s ? { ...x, scheduleName: schLabel, partLabel, itemLabel } : x));
    }
    setScheduleList([...updated]);
  };

  // Load an existing complaint into the form when arriving in edit mode
  // (?edit=<CompID>). Used for defect rectification: the complainant edits all
  // details in the same form used for submission and resubmits to the SO.
  useEffect(() => {
    if (!editId) return;
    let cancelled = false;
    (async () => {
      try {
        const [{ data: d }, schRes] = await Promise.all([
          api.get(`/complaints/${editId}`),
          schedules.length ? Promise.resolve({ data: schedules }) : api.get('/masters/8').catch(() => ({ data: [] })),
        ]);
        if (cancelled) return;
        const schMaster = (schRes.data || []).filter((s) => !isNotKnownScheduleLabel(s.label));
        const legacyNotKnownScheduleIds = new Set(
          (schRes.data || []).filter((s) => isNotKnownScheduleLabel(s.label)).map((s) => String(s.value))
        );
        setIsDraftComplaint(Number(d.IsTemp) === 1);
        setLoadedCompTypeName(d.CompTypeName || '');
        if (!isInformant) setComplainantIsIcaiMember(d.CompMembershipNo ? 'yes' : 'no');
        const stateObj = states.find((s) => String(s.value) === String(d.StateID));
        const resStateObj = states.find((s) => String(s.value) === String(d.RStateID));
        const profStateObj = states.find(
          (s) => String(s.value) === String(Number(d.IsFirm) === 1 ? d.FirmProfStateID : d.RStateID)
        );
        setForm({
          ...form,
          formType: d.FormType || 'A',
          compTypeId: d.CompType != null ? String(d.CompType) : '',
          name: d.Name || '',
          email: d.EmailID || '',
          countryCode: d.CountryCode || '91',
          mobile: d.MobileNo || '',
          stdCode: d.STDCode || '',
          landlineNo: d.LandlineNo || '',
          address: d.Address || '',
          area: d.Area || '',
          landmark: d.Landmark || '',
          stateId: d.StateID != null ? String(d.StateID) : '',
          cityId: d.CityID != null ? String(d.CityID) : '',
          pincode: d.Pincode != null ? String(d.Pincode).trim().replace(/\.0+$/, '') : (d.PinCode != null ? String(d.PinCode).trim().replace(/\.0+$/, '') : ''),
          aadharNo: d.AadharNo || '',
          compMembershipNo: d.CompMembershipNo || '',
          aadharPhoto: d.AadharPhoto || '',
          identityType: d.IdentityType || (d.AadharNo ? 'PAN' : ''),
          complaintantSignature: d.ComplaintantSignature || '',
          signedFormICopy: d.SignedFormICopy || '',
          complainantRegion: regionForState(stateObj?.label, d.Region || stateObj?.Region || stateObj?.region),
          salutation: d.Salutation || '',
          relationName: d.RelationName || '',
          isFirm: Number(d.IsFirm) === 1,
          resType: Number(d.IsFirm) === 1 ? 'firm' : 'member',
          firmNo: d.FirmNo || '',
          nameOfFirm: d.NameofFirm || (Number(d.IsFirm) === 1 ? d.FirmNo : '') || '',
          firmProfAddress: d.FirmProfAddress || '',
          firmCommAddress: d.FirmCommAddress || '',
          firmProfStateId: d.FirmProfStateID != null ? String(d.FirmProfStateID) : '',
          firmProfCityId: d.FirmProfCityID != null ? String(d.FirmProfCityID) : '',
          resRegistrationNo: d.ResRegistrationNo || '',
          resName: d.ResName || '',
          resCountryCode: d.ResCountryCode || '91',
          resMobile: d.ResMobileNo || '',
          resStdCode: d.ResSTDCode || '',
          resLandlineNo: d.ResLandlineNo || '',
          resEmail: d.ResEmailID || '',
          resProfessionalAddress: d.ResProfAddress || '',
          resCommunicationAddress: d.ResCommAddress || '',
          resStateId: d.RStateID != null ? String(d.RStateID) : '',
          resCityId: d.RCityID != null ? String(d.RCityID) : '',
          resStateName: d.RStateName || '',
          resCityName: d.RCityName || d.RCityname || '',
          resRStateName: d.RStateName || '',
          resRCityName: d.RCityName || d.RCityname || '',
          resRegion: regionForState(profStateObj?.label || d.RStateName, d.RRegion),
          resComRegion: regionForState(resStateObj?.label || d.RStateName, d.RComRegion),
          regulatorName: d.RegulatorName || '',
          regulatorDesignation: d.RegulatorDesignation || '',
          regulatorId: d.RegulatorID != null ? String(d.RegulatorID) : '',
          regulatorAttachment: d.RegulatorAttachment || '',
          briefStatement: d.BriefStatement || '',
          briefAttachment: d.BriefAttachment || '',
          particularMisconduct: d.ParticularMisconduct || '',
          misconductAttachment: d.MisconductAttachment || '',
          paymentMode: d.PaymentMode != null ? String(d.PaymentMode) : '',
          paymentDate: toDateInput(d.PaymentDate),
          transRefNo: d.TransRefNo || '',
          gstinNo: d.GSTINNo || '',
          instrumentNo: d.InstrumentNo || '',
          instrumentDate: toDateInput(d.InstrumentDate),
          taxableAmount: d.TaxableAmount != null ? String(d.TaxableAmount) : '',
          taxRate: d.TaxRate != null ? String(d.TaxRate) : '',
          gstType: d.GSTType || 'CGST&SGST',
          natureOfAllegation: d.NatureOfAllegation || '',
          verificationDate: toDateInput(d.VerificationDate) || toDateInput(new Date()),
          verificationTime: d.VerificationTime || currentTimeText(),
          verificationPlace: d.VerificationPlace || '',
          isChkSameAddress: Number(d.isChkSameAddress) === 1,
          isAnswerable: d.IsAnswerable != null ? String(d.IsAnswerable) : '0',
        });
        setDocs((d.documents || []).map((x) => ({
          documentId: x.DocumentID || '',
          docUrl: x.DocURL || '',
          fileName: x.DocURL || '',
        })));
        setAudioVideo((d.audioVideo || []).map((a) => ({
          attachment: a.Attachment || a.attachment || '',
          fileName: a.FileName || a.fileName || String(a.Attachment || a.attachment || '').split(/[\\/]/).pop(),
        })));
        setIsAudioVideo(
          d.IsAudioVideo != null
            ? String(d.IsAudioVideo)
            : (Array.isArray(d.audioVideo) && d.audioVideo.length ? '1' : '0')
        );
        const savedCert = String(d.digitalEvidenceCert || '').trim();
        setDigitalEvidenceCert(savedCert);
        setWantsDigitalCert(savedCert ? '1' : '0');
        setPersons((d.factPersons || []).map((p) => ({
          personName: p.PersonName || '',
          personMobile: p.PersonMobile || '',
          personEmail: p.PersonEmail || '',
        })));
        setAnswerableMembers((d.answerable || []).map((m) => ({
          memName: m.MemName || '',
          memRegistrationNo: m.MemRegistrationNo || '',
          memCountryCode: m.MemCountryCode || '91',
          memMobileNo: m.MemMobileNo || '',
          memSTDCode: m.MemSTDCode || '',
          memLandlineNo: m.MemLandlineNo || '',
          memEmailID: m.MemEmailID || '',
          memProAddress: m.MemProAddress || '',
          memCommAddress: m.MemCommAddress || '',
          memProState: m.MemStateName || '',
          memProCity: m.MemCityName || '',
          memCommStateId: m.MemCommStateID != null ? String(m.MemCommStateID) : '',
          memCommCityId: m.MemCommCityID != null ? String(m.MemCommCityID) : '',
          memProRegion: m.MemProRegion || '',
          memCommRegion: m.MemCommRegion || '',
          firmNo: m.FirmNo || '',
        })));
        const scheds = (d.schedules || []).map((s) => {
          const notKnown = (s.Schedule == null && s.PartNo == null && s.ItemNo == null)
            || legacyNotKnownScheduleIds.has(String(s.Schedule));
          return {
            schedule: notKnown ? NOT_KNOWN_SCHEDULE : (s.Schedule != null ? String(s.Schedule) : ''),
            partNo: notKnown ? '' : (s.PartNo != null ? String(s.PartNo) : ''),
            itemNo: notKnown ? '' : (s.ItemNo != null ? String(s.ItemNo) : ''),
            misconductDate: toDateInput(s.MisconductDate),
            misconductDateFrom: toDateInput(s.Miscondate || s.MisconductDate),
            misconductDateTo: toDateInput(s.MisconductDateTo),
            scheduleName: notKnown ? 'Not Known' : '',
            partLabel: '',
            itemLabel: '',
            isNotKnown: notKnown ? 1 : 0,
          };
        });
        setScheduleList(scheds);
        resolveScheduleLabels(scheds, schMaster);
        if (d.StateID) loadCities(d.StateID, setCities);
        if (d.RStateID) loadCities(d.RStateID, setCommCities);
        // Load professional-state cities for the respondent (firm or member).
        if (Number(d.IsFirm) === 1) {
          if (d.FirmProfStateID) loadCities(d.FirmProfStateID, setProfCities);
        } else {
          // For member records, professional state/city may be stored as names (lookup).
          // Resolve to master IDs so the professional dropdowns preselect on edit.
          const stName = String(d.RStateName || '').trim();
          const ctName = String(d.RCityName || d.RCityname || '').trim();
          let stId = '';
          let ctId = '';
          try {
            const pr = await api.post('/masters/resolve-place', { stateName: stName, cityName: ctName });
            stId = pr.data?.stateId || '';
            ctId = pr.data?.cityId || '';
          } catch (_) {}
          if (stId) {
            try {
              const cr = await api.get(`/masters/7?option1=${stId}`);
              setProfCities(cr.data || []);
            } catch (_) {}
            setForm((f) => ({ ...f, firmProfStateId: stId, firmProfCityId: ctId || f.firmProfCityId }));
          } else if (d.RStateID) {
            loadCities(d.RStateID, setProfCities);
            setForm((f) => ({ ...f, firmProfStateId: String(d.RStateID), firmProfCityId: d.RCityID != null ? String(d.RCityID) : f.firmProfCityId }));
          }
        }
        if (d.CompType) {
          api.get(`/masters/33?option1=${d.CompType}`).then((r) => setRegulators(r.data)).catch(() => {});
        }
      } catch (_) {
        popup.error('Failed to load complaint for editing');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId]);

  const onStateChange = (e) => {
    const v = e.target.value;
    const st = states.find((s) => String(s.value) === String(v));
    setForm({ ...form, stateId: v, cityId: '', complainantRegion: regionForState(st?.label, st?.Region || st?.region) });
    loadCities(v, setCities);
  };

  // Communication State -> sets resStateId/resCityId and auto Communication Region
  const onCommStateChange = (e) => {
    const v = e.target.value;
    const st = commStates.find((s) => String(s.value) === String(v));
    setForm({ ...form, resStateId: v, resCityId: '', resComRegion: regionForState(st?.label, st?.Region || st?.region) });
    loadCities(v, setCommCities);
  };

  // Professional State -> firmProfStateId / firmProfCityId and auto Professional Region
  // (shared by Firm and Member respondent professional address)
  const onProfStateChange = (e) => {
    const v = e.target.value;
    const st = profStates.find((s) => String(s.value) === String(v));
    const stateName = st?.label || '';
    setForm({
      ...form,
      firmProfStateId: v,
      firmProfCityId: '',
      resRegion: regionForState(st?.label, st?.Region || st?.region),
      resRStateName: stateName,
      resRCityName: '',
      resStateName: stateName,
      resCityName: '',
    });
    loadCities(v, setProfCities);
  };

  const onProfCityChange = (e) => {
    const v = e.target.value;
    const ct = profCities.find((c) => String(c.value) === String(v));
    const cityName = ct?.label || '';
    setForm((f) => ({
      ...f,
      firmProfCityId: v,
      resRCityName: cityName,
      resCityName: cityName,
    }));
  };

  const onCompTypeChange = async (e) => {
    const v = e.target.value;
    const label = compTypes.find((c) => String(c.value) === String(v))?.label || '';
    const gov = GOV_COMP_TYPE_LABELS.includes(label);
    const isOrg = !!v && !/individual/i.test(label);
    setLoadedCompTypeName(label);
    setForm({
      ...form,
      compTypeId: v,
      taxableAmount: gov ? '0' : (form.taxableAmount === '0' ? '2950' : form.taxableAmount),
      taxRate: gov ? '0' : (form.taxRate === '0' ? '18' : form.taxRate),
      // Do not carry organisation details into an Individual complaint.
      ...(isOrg ? {} : { regulatorName: '', regulatorDesignation: '', regulatorAttachment: '' }),
    });
    if (v) {
      try {
        const { data } = await api.get(`/masters/33?option1=${v}`);
        setRegulators(data);
      } catch (_) { setRegulators([]); }
    }
  };

  useEffect(() => {
    if (!form.compTypeId) return;
    const label = compTypes.find((c) => String(c.value) === String(form.compTypeId))?.label || '';
    if (!GOV_COMP_TYPE_LABELS.includes(label)) return;
    if (form.taxableAmount === '0' && form.taxRate === '0') return;
    setForm((prev) => ({ ...prev, taxableAmount: '0', taxRate: '0' }));
  }, [compTypes, form.compTypeId, form.taxableAmount, form.taxRate]);

  useEffect(() => {
    if (!form.compTypeId) { setRegulators([]); return; }
    const label = compTypes.find((c) => String(c.value) === String(form.compTypeId))?.label || '';
    if (!GOV_COMP_TYPE_LABELS.includes(label)) { setRegulators([]); return; }
    api.get(`/masters/33?option1=${form.compTypeId}`)
      .then((r) => setRegulators(r.data))
      .catch(() => setRegulators([]));
  }, [compTypes, form.compTypeId]);

  const onScheduleChange = async (e) => {
    const v = e.target.value;
    const notKnown = v === NOT_KNOWN_SCHEDULE;
    setScheduleItem({
      schedule: v,
      partNo: notKnown ? NOT_KNOWN_SCHEDULE : '',
      itemNo: notKnown ? NOT_KNOWN_SCHEDULE : '',
      misconductDate: '',
      misconductDateFrom: '',
      misconductDateTo: '',
    });
    setItems([]);
    if (!v || notKnown) { setParts([]); return; }
    const r = await api.get(`/masters/10?option1=${v}`);
    setParts(r.data);
  };

  const onPartChange = async (e) => {
    const v = e.target.value;
    setScheduleItem({ ...scheduleItem, partNo: v, itemNo: '' });
    if (v) {
      const r = await api.get(`/masters/9?option1=${v}`);
      setItems(r.data);
    } else setItems([]);
  };

  const loadCaptcha = async () => {
    try {
      const { data } = await api.get('/captcha/generate');
      setCaptcha(data);
      setCaptchaAnswer('');
    } catch (_) {}
  };

  const loadMemberAnsCaptcha = async () => {
    try {
      const { data } = await api.get('/captcha/generate');
      setMemAnsCaptcha(data);
      setMemAnsCaptchaAnswer('');
    } catch (_) {}
  };

  const loadCompCaptcha = async () => {
    try {
      const { data } = await api.get('/captcha/generate');
      setCompCaptcha(data);
      setCompCaptchaAnswer('');
    } catch (_) {}
  };

  // CAPTCHA auto-mode: load it as soon as the relevant section is shown —
  // no "Load CAPTCHA" click required. Reloads when the respondent type flips
  // between Member (lookup captcha) and Firm (answerable-member captcha).
  useEffect(() => {
    if (form.resType === 'firm') loadMemberAnsCaptcha();
    else loadCaptcha();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.resType]);

  useEffect(() => {
    if (isSubSO || isInformant) loadCompCaptcha();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSubSO, isInformant]);

  const onGetMemberDetails = async () => {
    if (!memberRegNo) { popup.warning('Please enter Membership No'); return; }
    if (!captchaAnswer) { popup.warning('Please enter CAPTCHA'); return; }
    setMemberLookupBusy(true);
    try {
      try {
        const vr = await api.post('/captcha/verify', { id: captcha.id, answer: captchaAnswer });
        if (!vr.data.valid) { popup.warning('Invalid CAPTCHA'); loadCaptcha(); return; }
      } catch (_) { popup.warning('Invalid CAPTCHA'); loadCaptcha(); return; }
      try {
        const { data } = await api.post('/auth/member-lookup', { membershipNo: memberRegNo });
        // Resolve the ICAI state/city names to master IDs. The city may be
        // inactive or absent from tbl_CityMaster (e.g. DOMBIVALI, MUMBAI), so
        // use the resolver which activates/adds it before loading the dropdown.
        let resolved = null;
        try {
          const pr = await api.post('/masters/resolve-place', {
            stateName: data.professionalState || '',
            cityName: data.city || '',
          });
          resolved = pr.data || null;
        } catch (_) {}
        const stateList = profStates.length ? profStates : commStates;
        const st = resolved?.stateId
          ? stateList.find((s) => String(s.value) === String(resolved.stateId))
          : stateList.find(
            (s) => String(s.label || '').trim().toLowerCase() === String(data.professionalState || '').trim().toLowerCase()
          );
        const stateId = st ? String(st.value) : (resolved?.stateId || '');
        let profCityId = resolved?.cityId ? String(resolved.cityId) : '';
        if (stateId) {
          try {
            const cr = await api.get(`/masters/7?option1=${stateId}`);
            const clist = cr.data || [];
            setProfCities(clist);
            if (!profCityId) {
              const cm = clist.find(
                (c) => String(c.label || '').trim().toLowerCase() === String(data.city || '').trim().toLowerCase()
              );
              if (cm) profCityId = String(cm.value);
            }
          } catch (_) {}
        }
        setForm((f) => ({
          ...f,
          resRegistrationNo: memberRegNo,
          resName: data.name || '',
          resEmail: data.email || '',
          resMobile: data.mobile || '',
          resProfessionalAddress: data.professionalAddress || '',
          resRStateName: data.professionalState || '',
          resRCityName: data.city || '',
          resStateName: data.professionalState || '',
          resCityName: data.city || '',
          firmProfStateId: stateId,
          firmProfCityId: profCityId,
          resRegion: regionForState(st?.label || data.professionalState, st?.Region || st?.region),
        }));
        loadCaptcha();
      } catch (ex) {
        popup.error(ex.response?.data?.error || 'Member not found');
        loadCaptcha();
      }
    } finally {
      setMemberLookupBusy(false);
    }
  };

  const onGetMemberAnsDetails = async () => {
    if (!memRegNo) { popup.warning('Please enter Membership No'); return; }
    if (!memAnsCaptchaAnswer) { popup.warning('Please enter CAPTCHA'); return; }
    setMemAnsLookupBusy(true);
    try {
      try {
        const vr = await api.post('/captcha/verify', { id: memAnsCaptcha.id, answer: memAnsCaptchaAnswer });
        if (!vr.data.valid) { popup.warning('Invalid CAPTCHA'); loadMemberAnsCaptcha(); return; }
      } catch (_) { popup.warning('Invalid CAPTCHA'); loadMemberAnsCaptcha(); return; }
      try {
        const { data } = await api.post('/auth/member-lookup', { membershipNo: memRegNo });
        const st = memCommStates.find((s) => s.label?.toLowerCase() === (data.professionalState || '').toLowerCase());
        setMemName(data.name || '');
        setMemMobile(data.mobile || '');
        setMemEmail(data.email || '');
        setMemProAddress(data.professionalAddress || '');
        setMemProState(data.professionalState || '');
        setMemProCity(data.city || '');
        setMemProRegion(regionForState(st?.label || data.professionalState, st?.Region));
        loadMemberAnsCaptcha();
      } catch (ex) {
        popup.error(ex.response?.data?.error || 'Member not found');
        loadMemberAnsCaptcha();
      }
    } finally {
      setMemAnsLookupBusy(false);
    }
  };

  const onGetComplainantDetails = async () => {
    const mno = String(form.compMembershipNo || '').trim();
    if (!mno) { popup.warning('Please enter Membership No'); return; }
    if (!compCaptchaAnswer) { popup.warning('Please enter CAPTCHA'); return; }
    setCompLookupBusy(true);
    try {
      try {
        const vr = await api.post('/captcha/verify', { id: compCaptcha.id, answer: compCaptchaAnswer });
        if (!vr.data.valid) { popup.warning('Invalid CAPTCHA'); loadCompCaptcha(); return; }
      } catch (_) { popup.warning('Invalid CAPTCHA'); loadCompCaptcha(); return; }
      const { data } = await api.post('/auth/member-lookup', {
        membershipNo: mno,
      });
      const st = states.find(
        (s) => String(s.label || '').trim().toLowerCase() === String(data.professionalState || '').trim().toLowerCase()
      );
      let cityId = '';
      if (st) {
        try {
          const cr = await api.get(`/masters/7?option1=${st.value}`);
          const clist = cr.data || [];
          setCities(clist);
          const cm = clist.find(
            (c) => String(c.label || '').trim().toLowerCase() === String(data.city || '').trim().toLowerCase()
          );
          if (cm) cityId = String(cm.value);
        } catch (_) {}
      }
      setForm((f) => ({
        ...f,
        compMembershipNo: mno.toUpperCase(),
        name: data.name || f.name,
        email: data.email || f.email,
        mobile: data.mobile || f.mobile,
        countryCode: f.countryCode || '91',
        address: data.professionalAddress || f.address,
        stateId: st ? String(st.value) : f.stateId,
        cityId: cityId || (st ? '' : f.cityId),
        complainantRegion: st ? regionForState(st.label, st.Region || st.region) : f.complainantRegion,
      }));
      popup.success('Complainant details fetched from ICAI records.');
      loadCompCaptcha();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Complainant details not found');
      loadCompCaptcha();
    } finally {
      setCompLookupBusy(false);
    }
  };

  const onSameAddress = (e) => {
    const checked = e.target.checked;
    if (!checked) {
      // Stop syncing only. Keep copied communication values as-is for manual edit.
      setForm((f) => ({ ...f, isChkSameAddress: false }));
      return;
    }
    setForm((f) => ({
      ...f,
      isChkSameAddress: true,
      ...correspondenceFromProfessional(f, commStates, profCities, commCities),
    }));
  };

  const onPersonAdd = () => {
    if (!personName.trim() && !personMobile && !personEmail.trim()) { popup.warning('Please enter at least one detail of the person'); return; }
    if (personName && !isValidName(personName)) { popup.warning('Please enter a valid Name of Person (letters only)'); return; }
    if (personMobile && !isValidMobile(personMobile, '91')) { popup.warning('Please enter valid 10-digit mobile number (starting 6-9)'); return; }
    if (personEmail && !isValidEmail(personEmail)) { popup.warning('Please enter valid email ID'); return; }
    setPersons([...persons, { personName: personName.trim(), personMobile, personEmail: personEmail.trim() }]);
    setPersonName(''); setPersonMobile(''); setPersonEmail('');
  };

  const onScheduleAdd = () => {
    const { schedule, partNo, itemNo, misconductDate, misconductDateFrom, misconductDateTo } = scheduleItem;
    const notKnown = schedule === NOT_KNOWN_SCHEDULE;
    if (!schedule) { popup.warning('Please select Schedule Number'); return; }
    if (!notKnown && (!partNo || !itemNo)) { popup.warning('Please select Part Number and Item Number'); return; }
    if (!notKnown && misconductDate && isFutureDate(misconductDate)) {
      popup.warning('Misconduct Date cannot be in the future');
      return;
    }
    if (!notKnown && misconductDateFrom && isFutureDate(misconductDateFrom)) {
      popup.warning('Misconduct Period Date From cannot be in the future');
      return;
    }
    if (!notKnown && misconductDateTo && isFutureDate(misconductDateTo)) {
      popup.warning('Misconduct Period Date To cannot be in the future');
      return;
    }
    if (!notKnown && misconductDateFrom && misconductDateTo && !isDateRangeOk(misconductDateFrom, misconductDateTo)) {
      popup.warning('Misconduct Period Date To must be on or after Date From');
      return;
    }
    if (!notKnown && misconductDate && misconductDateFrom && misconductDateTo
      && !(new Date(misconductDateFrom) <= new Date(misconductDate) && new Date(misconductDate) <= new Date(misconductDateTo))) {
      popup.warning('Misconduct Date must lie within the Misconduct Period (From - To)');
      return;
    }
    const schName = notKnown ? 'Not Known' : (schedules.find((s) => String(s.value) === schedule)?.label || schedule);
    const partLabel = notKnown ? '' : (parts.find((p) => String(p.value) === partNo)?.label || partNo);
    const itemLabel = notKnown ? '' : (items.find((i) => String(i.value) === itemNo)?.label || itemNo);
    const exists = scheduleList.find((s) => s.schedule === schedule && s.partNo === partNo && s.itemNo === itemNo);
    if (exists) { popup.warning('Selected Schedule already Exists'); return; }
    setScheduleList([...scheduleList, {
      schedule: notKnown ? null : schedule,
      partNo: notKnown ? null : partNo,
      itemNo: notKnown ? null : itemNo,
      misconductDate: notKnown ? '' : misconductDate,
      misconductDateTo: notKnown ? null : (misconductDateTo || null),
      misconductDateFrom: notKnown ? null : (misconductDateFrom || null),
      scheduleName: schName, partLabel, itemLabel,
      isNotKnown: notKnown ? 1 : 0,
    }]);
    setScheduleItem({ schedule: '', partNo: '', itemNo: '', misconductDate: '', misconductDateFrom: '', misconductDateTo: '' });
  };

  const onDocAdd = (path, name, size = 0) => {
    if (!docName) { popup.warning('Please enter Document/Evidence Name'); return; }
    const totalSize = docs.reduce((sum, d) => sum + (Number(d.size) || 0), 0) + (Number(size) || 0);
    if (totalSize > MAX_DOC_BYTES) {
      popup.warning('Total uploaded document size should be less than 150 MB. You can add remaining documents later using the Additional Document option.');
      return;
    }
    setDocs([...docs, { documentId: docName.trim(), docUrl: path, fileName: name, size: Number(size) || 0 }]);
    setDocName('');
  };

  const onDocsAddMany = (uploaded) => {
    if (!docName) { popup.warning('Please enter Document/Evidence Name'); return; }
    const current = docs.reduce((sum, d) => sum + (Number(d.size) || 0), 0);
    const incoming = (uploaded || []).reduce((sum, f) => sum + (Number(f.size) || 0), 0);
    if (current + incoming > MAX_DOC_BYTES) {
      popup.warning('Total uploaded document size should be less than 150 MB. You can add remaining documents later using the Additional Document option.');
      return;
    }
    setDocs([
      ...docs,
      ...(uploaded || []).map((f) => ({ documentId: docName.trim(), docUrl: f.path, fileName: f.name, size: Number(f.size) || 0 })),
    ]);
    setDocName('');
  };

  const onAudioVideoAdd = (uploaded) => {
    setAudioVideo((prev) => [
      ...prev,
      ...(uploaded || []).map((f) => ({ attachment: f.path, fileName: f.name })),
    ]);
  };

  const onAudioVideoChange = (value) => {
    setIsAudioVideo(value);
    if (value === '0') {
      setAudioVideo([]);
      setWantsDigitalCert('0');
      setDigitalEvidenceCert('');
    }
  };

  const onDigitalCertAdd = (uploaded) => {
    const f = (uploaded || [])[0];
    if (f) setDigitalEvidenceCert(f.path);
  };

  const onAnswerableAdd = async () => {
    if (!memRegNo) { popup.warning('Please enter Member Registration No'); return; }
    if (!/^[A-Za-z0-9-]{5,20}$/.test(String(memRegNo).trim())) { popup.warning('Please enter a valid Membership No (5-20 letters/digits)'); return; }
    if (!memAnsCaptchaAnswer) { popup.warning('Please complete CAPTCHA verification'); return; }
    if (memMobile && !isValidMobile(memMobile, memCountryCode)) {
      popup.warning(String(memCountryCode) === '91'
        ? 'Please enter valid 10-digit mobile number (starting 6-9)'
        : 'Please enter a valid mobile number');
      return;
    }
    if (!memEmail) { popup.warning('Please enter Email ID'); return; }
    if (!isValidEmail(memEmail)) { popup.warning('Please enter valid email ID'); return; }
    if (memName && !isValidName(memName)) { popup.warning('Please enter a valid Name (letters only)'); return; }
    if (!memProAddress.trim()) { popup.warning('Please enter Professional Address'); return; }
    if (!memCommAddress.trim()) { popup.warning('Please enter Communication Address'); return; }
    if (!memProState.trim()) { popup.warning('Please get the member details to fetch Professional State'); return; }
    if (!memProCity.trim()) { popup.warning('Please get the member details to fetch Professional City'); return; }
    if (!memCommStateId) { popup.warning('Please select Communication State'); return; }
    if (!memCommCityId) { popup.warning('Please select Communication City'); return; }
    const proRegion = regionForState(memProState, memProRegion);
    if (!proRegion) { popup.warning('Professional Region could not be determined.'); return; }
    const commStateObj = memCommStates.find((s) => String(s.value) === String(memCommStateId));
    const commRegion = regionForState(commStateObj?.label, memCommRegion);
    if (!commRegion) { popup.warning('Communication Region could not be determined.'); return; }
    if (form.resRegistrationNo === memRegNo) { popup.warning('Respondent and Answerable member cannot be same'); return; }
    if (answerableMembers.find((m) => m.memRegistrationNo === memRegNo)) { popup.warning('Already added Answerable member'); return; }
    setAnswerableMembers([...answerableMembers, {
      memName, memRegistrationNo: memRegNo, memCountryCode, memMobileNo: memMobile,
      memSTDCode: memStdCode, memLandlineNo: memLandline, memEmailID: memEmail,
      memProAddress, memCommAddress, memProState, memProCity,
      memCommStateId, memCommCityId, memProRegion: proRegion, memCommRegion: commRegion, firmNo: form.firmNo,
    }]);
    setMemName(''); setMemRegNo(''); setMemMobile(''); setMemStdCode(''); setMemLandline('');
    setMemEmail(''); setMemProAddress(''); setMemCommAddress(''); setMemProState('');
    setMemProCity(''); setMemCommStateId(''); setMemCommCityId(''); setMemProRegion(''); setMemCommRegion('');
    setMemAnsCaptcha(null); setMemAnsCaptchaAnswer('');
  };

  const validate = () => {
    // Informant (information) records keep every field optional.
    if (isInformant) return null;
    if (!form.compTypeId) return 'Please select Type of Complaint';
    const ctLabel = loadedCompTypeName || compTypes.find((c) => String(c.value) === String(form.compTypeId))?.label || '';
    if (!isInformant && complainantIsIcaiMember === 'yes' && isSubSO && !String(form.compMembershipNo || '').trim()) return 'Please enter Complainant Membership No';
    const isOrgComplainant = form.compTypeId && !/individual/i.test(ctLabel);
    if (isOrgComplainant && !String(form.regulatorName || '').trim()) return 'Please enter Organisation / Entity Name';
    if (isOrgComplainant && !String(form.regulatorDesignation || '').trim()) return 'Please enter Designation / Capacity';
    if (!form.name) return 'Please enter Name';
    if (!isValidName(form.name)) return 'Please enter a valid Name (letters, spaces, dots, hyphens only)';
    if (!isInformant && complainantIsIcaiMember === 'yes' && form.compMembershipNo && !/^[A-Za-z0-9-]{5,20}$/.test(String(form.compMembershipNo).trim())) {
      return 'Please enter a valid Complainant Membership No (5-20 letters/digits)';
    }
    if (!form.email) return 'Please enter Email ID';
    if (!isValidEmail(form.email)) return 'Please enter a valid Email ID';
    if (!form.countryCode) return 'Please enter Country Code';
    if (!form.mobile) return 'Please enter Mobile No';
    if (!isValidMobile(form.mobile, form.countryCode)) {
      return String(form.countryCode) === '91'
        ? 'Please enter a valid 10-digit Mobile No (starting 6-9)'
        : 'Please enter a valid Mobile No';
    }
    if (form.stdCode && !isValidStdCode(form.stdCode)) return 'Please enter a valid STD Code (2-4 digits)';
    if (form.landlineNo && !isValidLandline(form.landlineNo)) return 'Please enter a valid Landline No (6-8 digits)';
    if (!form.address) return 'Please enter Flat, House no., Building, Company, Apartment';
    if (!form.area) return 'Please enter Area, Street, Sector, Village';
    if (!form.stateId) return 'Please select State';
    if (!form.cityId) return 'Please select City';
    if (!isValidPincode(form.pincode)) return 'Please enter valid 6-digit Pincode';
    if (!form.identityType) return 'Please select Identity Type';
    if (!String(form.aadharNo || '').trim()) return 'Please enter Identity Number';
    const identityErr = validateIdentityNumber(form.identityType, form.aadharNo);
    if (identityErr) return identityErr;
    if (!form.aadharPhoto) return 'Please upload Identity Proof';
    if (!isInformant && isAudioVideo === '1' && audioVideo.length === 0) {
      return 'Please upload Audio/Video Evidence or select No';
    }
    if (!isInformant && isAudioVideo === '1' && wantsDigitalCert === '1' && !digitalEvidenceCert) {
      return 'Please upload the Digital Evidence Certificate or select No';
    }
    if (!isSubSO && !isInformant && !form.complaintantSignature) return 'Please upload Complainant Signature';

    if (form.resType === 'member') {
      if (!form.resName) return 'Please enter Respondent Name';
      if (!isValidName(form.resName)) return 'Please enter a valid Respondent Name (letters only)';
      if (!form.resRegistrationNo) return 'Please enter Membership Number';
      if (!/^[A-Za-z0-9-]{5,20}$/.test(String(form.resRegistrationNo).trim())) {
        return 'Please enter a valid Membership Number (5-20 letters/digits)';
      }
      if (!form.resMobile) return 'Please enter Respondent Mobile No';
      if (!isValidMobile(form.resMobile, form.resCountryCode)) {
        return String(form.resCountryCode) === '91'
          ? 'Please enter a valid 10-digit Respondent Mobile No (starting 6-9)'
          : 'Please enter a valid Respondent Mobile No';
      }
      if (form.resEmail && !isValidEmail(form.resEmail)) return 'Please enter a valid Respondent Email ID';
      if (form.resStdCode && !isValidStdCode(form.resStdCode)) return 'Please enter a valid STD Code (2-4 digits)';
      if (form.resLandlineNo && !isValidLandline(form.resLandlineNo)) return 'Please enter a valid Landline No (6-8 digits)';
      if (!form.resProfessionalAddress) return 'Please enter Professional Address';
      if (!form.firmProfStateId) return 'Please select Professional State';
      if (!form.firmProfCityId) return 'Please select Professional City';
      if (!form.resCommunicationAddress) return 'Please enter Communication Address';
      if (!form.resStateId) return 'Please select Communication State';
      if (!form.resCityId) return 'Please select Communication City';
    } else {
    if (form.firmNo && !/^[A-Za-z0-9-]{1,20}$/.test(String(form.firmNo).trim())) return 'Please enter a valid Firm No (letters/digits)';
    if (!form.nameOfFirm) return 'Please enter Name of Firm';
    if (!isValidFirmName(form.nameOfFirm)) return 'Please enter a valid Name of Firm';
      if (form.resEmail && !isValidEmail(form.resEmail)) return 'Please enter a valid Firm Email ID';
      if (form.resMobile && !isValidMobile(form.resMobile, form.resCountryCode)) {
        return String(form.resCountryCode) === '91'
          ? 'Please enter a valid 10-digit Mobile No (starting 6-9)'
          : 'Please enter a valid Mobile No';
      }
      if (!form.resProfessionalAddress) return 'Please enter Professional Address';
      if (!form.resCommunicationAddress) return 'Please enter Communication Address';
      if (!form.firmProfStateId) return 'Please select Professional State';
      if (!form.firmProfCityId) return 'Please select Professional City';
      if (!form.resStateId) return 'Please select Communication State';
      if (!form.resCityId) return 'Please select Communication City';
    }

    if (!isInformant && !form.briefAttachment && !String(form.briefStatement || '').trim()) {
      return 'Please upload Particulars of Allegations or enter a remark';
    }
    if (scheduleList.length === 0) return 'Please add at least one allegation / misconduct';

    const isGovType = GOV_COMP_TYPE_LABELS.includes(ctLabel);
    if (!isGovType && !isInformant) {
      if (!form.paymentMode) return 'Please select Mode of Payment';
      if (!form.paymentDate) return 'Please enter Payment Date';
      if (isFutureDate(form.paymentDate)) return 'Payment Date cannot be in the future';
      if (form.transRefNo && String(form.transRefNo).trim().length < 3) return 'Please enter a valid Transaction Reference No';
      if (form.instrumentNo && String(form.instrumentNo).trim().length < 3) return 'Please enter a valid Instrument Number';
      if (form.instrumentDate && isFutureDate(form.instrumentDate)) return 'Instrument Date cannot be in the future';
      if (!form.taxableAmount) return 'Please enter Taxable Amount';
      if (!(parseFloat(form.taxableAmount) > 0)) return 'Please enter a valid Taxable Amount';
      if (!form.taxRate) return 'Please enter Tax Rate';
      if (form.gstinNo && !isValidGstin(form.gstinNo)) return 'Please enter a valid GSTIN (15 characters, e.g., 22AAAAA0000A1Z5)';
    }
    if (!String(form.verificationDate || '').trim()) return 'Please enter Verification Date';
    if (!isSubSO && !isInformant && isFutureDate(form.verificationDate)) return 'Verification Date cannot be in the future';
    if (!String(form.verificationPlace || '').trim()) return 'Please enter Verification Place';
    if (requiresHardCopyDisclaimer && !disclaimerAccepted) {
      return 'Please read and accept the hard copy submission disclaimer before submitting the complaint';
    }
    return null;
  };

  const handleSubmit = async (preview = false) => {
    if (!preview) {
      const vErr = validate();
      if (vErr) { popup.error(vErr); return; }
    }
    setBusy(true);
    try {
      const T = (v) => String(v ?? '').trim();
      const submittedAt = new Date();
      const verificationCityLabel = cities.find((c) => String(c.value) === String(form.cityId))?.label || '';
      // RStateName / RCityName carry the respondent's professional place names;
      // RStateID / RCityID carry the communication place IDs. Resolve the names
      // from the selected dropdowns so a firm without "same address" still
      // prints its professional state/city in Form I.
      const professionalStateName = form.resType === 'firm'
        ? (profStates.find((s) => String(s.value) === String(form.firmProfStateId))?.label
          || commStates.find((s) => String(s.value) === String(form.firmProfStateId))?.label
          || form.resRStateName
          || '')
        : (form.resRStateName || form.resStateName || '');
      const professionalCityName = form.resType === 'firm'
        ? (profCities.find((c) => String(c.value) === String(form.firmProfCityId))?.label
          || commCities.find((c) => String(c.value) === String(form.firmProfCityId))?.label
          || form.resRCityName
          || '')
        : (form.resRCityName || form.resCityName || '');
      const payload = {
        ...form,
        name: T(form.name), email: T(form.email),
        address: T(form.address), area: T(form.area), landmark: T(form.landmark),
        pincode: T(form.pincode),         aadharNo: T(form.aadharNo).toUpperCase(),
        identityType: form.identityType || null,
        compMembershipNo: T(form.compMembershipNo).toUpperCase(),
        nameOfFirm: T(form.nameOfFirm), firmNo: T(form.firmNo).toUpperCase(),
        resName: T(form.resName), resRegistrationNo: T(form.resRegistrationNo).toUpperCase(),
        resMobile: T(form.resMobile), resEmail: T(form.resEmail),
        resProfessionalAddress: T(form.resProfessionalAddress),
        resCommunicationAddress: T(form.resCommunicationAddress),
        transRefNo: T(form.transRefNo), instrumentNo: T(form.instrumentNo),
        gstinNo: T(form.gstinNo),
        briefStatement: T(form.briefStatement),
        briefAttachment: form.briefAttachment,
        particularMisconduct: T(form.briefStatement) || T(form.particularMisconduct),
        regulatorName: T(form.regulatorName), regulatorDesignation: T(form.regulatorDesignation),
        resStateName: professionalStateName,
        resCityName: professionalCityName,
        rStateName: professionalStateName,
        rCityName: professionalCityName,
        isAnswerable: form.isAnswerable === '1' || answerableMembers.length > 0 ? '1' : '0',
        documents: docs,
        isAudioVideo: isInformant ? '0' : (isAudioVideo === '1' ? '1' : '0'),
        audioVideo: isInformant || isAudioVideo !== '1' ? [] : audioVideo,
        digitalEvidenceCert: isInformant || isAudioVideo !== '1' || wantsDigitalCert !== '1'
          ? ''
          : digitalEvidenceCert,
        factPersons: persons,
        schedules: scheduleList,
        answerableMembers,
        isChkSameAddress: form.isChkSameAddress,
        verificationDate: isSubSO || isInformant ? T(form.verificationDate) : toDateInput(submittedAt),
        verificationTime: isSubSO || isInformant ? T(form.verificationTime) : currentTimeText(submittedAt),
        verificationPlace: T(form.verificationPlace) || verificationCityLabel,
        declaration: true,
        isFirm: form.resType === 'firm',
        isInformant,
      };
      for (const k of ['stateId', 'cityId', 'resStateId', 'resCityId', 'firmProfStateId', 'firmProfCityId']) {
        payload[k] = /^\d+$/.test(String(payload[k] || '').trim()) ? String(payload[k]).trim() : '';
      }
      // Preview is stored as a draft only. Online complaints wait for the hard
      // copy, and offline complaints create the complainant login on submit.
      const saveAsDraft = preview;
      const savePayload = { ...payload, isDraft: saveAsDraft };
      let data;
      if (isEdit) {
        data = (await api.put(`/complaints/${editId}`, savePayload)).data;
      } else {
        data = (await api.post('/complaints', savePayload)).data;
      }
      if (saveAsDraft) {
        const draftLabel = isInformant ? 'Information' : 'Complaint';
        if (isEdit) {
          popup.success(`Draft updated. You can continue editing and submit when ready.`);
        } else {
          const draftUrl = isInformant
            ? `/informant-register/new?edit=${data.CompID}&draft=1`
            : `/file-complaint?edit=${data.CompID}&draft=1`;
          popup.success(`${draftLabel} saved as draft (${data.CompNo}). You can update the details and submit when ready.`);
          navigate(draftUrl, { replace: true });
        }
      } else {
        if (isEdit) {
          if (isInformant && isDraftComplaint) {
            popup.success(`Information ${data.CompNo || editId} submitted and forwarded to the Info SO.`);
            navigate(`/informant-register/${data.CompID || editId}`);
            return;
          }
          if (isSubSO && isDraftComplaint) {
            popup.success(
              `Offline complaint ${data.CompNo || editId} submitted. ` +
              (data.ComplainantLoginCreated
                ? `A complainant login was created for ${data.ComplainantEmail}` +
                  (data.ComplainantOtpEmailSent
                    ? ' and the OTP has been emailed.'
                    : '; the OTP email could not be sent, so the complainant can request one from the login page.')
                : `The existing complainant login (${data.ComplainantEmail}) can now view this case.`)
            );
          } else if (data.HardCopyPending) {
            popup.success(`Complaint ${data.CompNo} submitted. Submission of Hardcopy of Form-I: ${HARD_COPY_DISCLAIMER}`);
          } else {
            popup.success(isDraftComplaint
              ? `Complaint ${data.CompNo || editId} submitted successfully`
              : 'Complaint updated and sent to SO successfully');
          }
          navigate(`/complaints/${data.CompID || editId}`);
        } else if (isInformant) {
          popup.success(`Information ${data.CompNo} submitted and forwarded to the Info SO.`);
          navigate(`/informant-register/${data.CompID}`);
        } else if (isSubSO) {
          popup.success(
            `Offline complaint ${data.CompNo} submitted and forwarded to the SO. ` +
            (data.ComplainantLoginCreated
              ? `A complainant login was created for ${data.ComplainantEmail}` +
                (data.ComplainantOtpEmailSent
                  ? ' and the OTP has been emailed.'
                  : '; the OTP email could not be sent, so the complainant can request one from the login page.')
              : `The existing complainant login (${data.ComplainantEmail}) can now view this case.`)
          );
          navigate(`/complaints/${data.CompID}`);
        } else if (data.HardCopyPending) {
          popup.success(`Complaint ${data.CompNo} filed successfully. Submission of Hardcopy of Form-I: ${HARD_COPY_DISCLAIMER}`);
          navigate(`/complaints/${data.CompID}`);
        } else {
          popup.success(`Complaint ${data.CompNo} filed successfully`);
          navigate(`/complaints/${data.CompID}`);
        }
      }
    } catch (ex) {
      popup.error(ex.response?.data?.error || 'Failed to file complaint');
    } finally {
      setBusy(false);
    }
  };

  const goBack = () => navigate(-1);

  const formTitle = isInformant
    ? 'Filing information before the Disciplinary Directorate'
    : (isGovEmp
      ? 'Filing disciplinary complaint accompanied with investigation report by Government/its agencies'
      : 'Filing disciplinary complaint by Private Individual/Company/Firm');

  const ctLabel = loadedCompTypeName || compTypes.find((c) => String(c.value) === String(form.compTypeId))?.label || '';
  const isGovType = GOV_COMP_TYPE_LABELS.includes(ctLabel);
  const vp = verificationParts(form.verificationDate);

  return (
    <div className={isInformant ? 'info-form' : undefined}>
      <div className="d-flex align-items-center mb-3">
        <button className="btn btn-outline-secondary me-3 btn-sm" onClick={goBack}><i className="bi bi-arrow-left"></i></button>
        <div>
          <h4 className="mb-0">
            {isInformant
              ? 'Register Information'
              : (isDraftComplaint
                ? 'Draft Complaint'
                : isEdit
                  ? 'Edit Complaint'
                  : isSubSO ? 'File Offline Complaint' : 'File New Complaint')}
            {!isInformant && <span className="fw-bold ms-2" style={{ fontSize: '0.99rem' }}>(FORM {formType})</span>}
          </h4>
          {isInformant
            ? <small className="text-muted">Enter the informant's details below. On submit, the information is forwarded to the Info SO for scrutiny.</small>
            : (isDraftComplaint
              ? <small className="text-muted">This complaint is saved as a draft. Update the details below and click Submit Complaint when ready. It will be treated as submitted, and assigned to the SO, only after you submit it.</small>
              : isEdit
                ? <small className="text-muted">Modify all complaint details using the complaint submission form. The updated complaint will be sent to the SO for re-scrutiny.</small>
                : isSubSO
                  ? <small className="text-muted">Enter the complainant's details below. On submit, a complainant login is created, the case is marked as an offline submission, and it is forwarded to the SO for scrutiny.</small>
                  : (!isDD && <small className="text-muted">{formTitle}</small>))}
        </div>
      </div>

      {/* ===== PARTICULARS OF COMPLAINANT / INFORMATION ===== */}
      <div className="card mb-3">
        <div className="card-header bg-primary text-white fw-semibold"><i className="bi bi-person me-2"></i>{isInformant ? 'Particulars of the Information' : 'Particulars of the Complaint'}</div>
        <div className="card-body">
          <div className="mb-3">
            <span className="badge bg-dark text-uppercase me-2">{isInformant ? 'Information' : `Form ${formType}`}</span>
            <span className="text-muted small">{formTitle}</span>
          </div>
          <div className="row g-3">
            <div className="col-md-4">
              <label className="form-label">{isInformant ? 'Type of Informant' : 'Type of Complaint *'}</label>
              <select className="form-select" value={form.compTypeId} onChange={onCompTypeChange} disabled={isEdit}>
                <option value="">--Select--</option>
                {compTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </div>
            {form.compTypeId && !/individual/i.test(ctLabel) && (
              <>
                <div className="col-md-4">
                  <label className="form-label">Organisation / Entity Name<span className="req-asterisk"> *</span></label>
                  <input className="form-control" value={form.regulatorName} onChange={set('regulatorName')} maxLength={200} />
                </div>
                <div className="col-md-4">
                  <label className="form-label">Designation / Capacity<span className="req-asterisk"> *</span></label>
                  <input className="form-control" value={form.regulatorDesignation} onChange={set('regulatorDesignation')} maxLength={200} />
                </div>
              </>
            )}
            {(isInformant || isSubSO) && (
              <div className="col-12">
                <div className="border rounded bg-light p-3">
                  <div className="row g-2 mb-3">
                    <div className="col-12">
                      <label className="form-label fw-semibold mb-1">Is the {isInformant ? 'informant' : 'complainant'} an ICAI member?<span className="req-asterisk"> *</span></label>
                      <div className="radio-card-list">
                        <label className="radio-card">
                          <input
                            className="form-check-input"
                            type="radio"
                            name="complainantIsIcaiMember"
                            value="yes"
                            checked={complainantIsIcaiMember === 'yes'}
                            onChange={() => setComplainantIsIcaiMember('yes')}
                          />
                          <span className="radio-card-label">Yes</span>
                        </label>
                        <label className="radio-card">
                          <input
                            className="form-check-input"
                            type="radio"
                            name="complainantIsIcaiMember"
                            value="no"
                            checked={complainantIsIcaiMember === 'no'}
                            onChange={() => {
                              setComplainantIsIcaiMember('no');
                              setForm((f) => ({ ...f, compMembershipNo: '' }));
                            }}
                          />
                          <span className="radio-card-label">No</span>
                        </label>
                      </div>
                    </div>
                  </div>
                  {complainantIsIcaiMember === 'yes' ? (
                    <div className="row g-2 align-items-end">
                      <div className="col-12 col-md-3">
                        <label className="form-label mb-1">Membership No.</label>
                        <input
                          className="form-control"
                          maxLength={20}
                          value={form.compMembershipNo}
                          onChange={set('compMembershipNo')}
                          readOnly={!isSubSO && !isInformant && !!user?.MembershipNo}
                          placeholder="ICAI membership no"
                        />
                      </div>
                      {(isInformant || isSubSO) && (
                        <>
                          <div className="col-6 col-md-2">
                            <label className="form-label mb-1">CAPTCHA</label>
                            <div className="d-flex align-items-center border rounded bg-white px-2" style={{ height: 38 }}>
                              {compCaptcha
                                ? <img src={compCaptcha.image} alt="CAPTCHA" height={30} style={{ cursor: 'pointer', maxWidth: '100%' }} onClick={loadCompCaptcha} title="Click to refresh" />
                                : <button className="btn btn-link btn-sm p-0" onClick={loadCompCaptcha} type="button">Load CAPTCHA</button>}
                            </div>
                          </div>
                          <div className="col-6 col-md-2">
                            <label className="form-label mb-1">Enter CAPTCHA</label>
                            <input
                              className="form-control"
                              value={compCaptchaAnswer}
                              onChange={(e) => setCompCaptchaAnswer(e.target.value)}
                              placeholder="Enter code"
                            />
                          </div>
                          <div className="col-6 col-md-2">
                            <label className="form-label mb-1 d-none d-md-block">&nbsp;</label>
                            <button className="btn btn-outline-secondary w-100" style={{ height: 38 }} onClick={loadCompCaptcha} type="button" title="Refresh CAPTCHA">
                              <i className="bi bi-arrow-clockwise me-1"></i>Refresh
                            </button>
                          </div>
                          <div className="col-6 col-md-3">
                            <label className="form-label mb-1 d-none d-md-block">&nbsp;</label>
                            <button type="button" className="btn btn-primary w-100" style={{ height: 38 }} disabled={compLookupBusy} onClick={onGetComplainantDetails}>
                              {compLookupBusy ? <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" /> : <i className="bi bi-search me-1" />}
                              Get Details
                            </button>
                          </div>
                        </>
                      )}
                      <div className="col-12">
                        <div className="form-text mt-0">{(isSubSO || isInformant) ? 'Enter ICAI membership number and CAPTCHA to fetch complainant details.' : 'Membership number is required for ICAI member complainants.'}</div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
            <div className="col-md-4">
              <label className="form-label">Name<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.name} onChange={set('name')} readOnly={!isDD && !isSubSO && !isInformant} />
            </div>
            <div className="col-md-4">
              <label className="form-label">Email ID<span className="req-asterisk"> *</span></label>
              <input type="email" className="form-control" maxLength={100} value={form.email} onChange={set('email')} readOnly={!isDD && !isSubSO && !isInformant} />
            </div>
            <div className="col-md-2">
              <label className="form-label">Country Code<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.countryCode} onChange={set('countryCode')}>
                {CCODES.map((c) => <option key={c} value={c}>+{c}</option>)}
              </select>
            </div>
            <div className="col-md-3">
              <label className="form-label">Mobile No<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.mobile} onChange={set('mobile')} readOnly={!isDD && !isSubSO && !isInformant} inputMode="numeric" maxLength={String(form.countryCode) === '91' ? 10 : 15} />
            </div>
            <div className="col-md-2">
              <label className="form-label">STD Code</label>
              <input className="form-control" maxLength={8} value={form.stdCode} onChange={set('stdCode')} inputMode="numeric" />
            </div>
            <div className="col-md-3">
              <label className="form-label">Landline No</label>
              <input className="form-control" maxLength={8} value={form.landlineNo} onChange={set('landlineNo')} inputMode="numeric" />
            </div>
            <div className="col-md-6">
              <label className="form-label">Flat, House no., Building, Company, Apartment<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.address} onChange={set('address')} />
            </div>
            <div className="col-md-6">
              <label className="form-label">Area, Street, Sector, Village<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.area} onChange={set('area')} />
            </div>
            <div className="col-md-4">
              <label className="form-label">Landmark</label>
              <input className="form-control" value={form.landmark} onChange={set('landmark')} />
            </div>
            <div className="col-md-3">
              <label className="form-label">State<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.stateId} onChange={onStateChange}>
                <option value="">--Select--</option>
                {states.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </div>
            <div className="col-md-3">
              <label className="form-label">City<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.cityId} onChange={set('cityId')} disabled={!form.stateId}>
                <option value="">--Select--</option>
                {cities.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </div>
            <div className="col-md-2">
              <label className="form-label">Pincode<span className="req-asterisk"> *</span></label>
              <input className="form-control" maxLength={6} value={form.pincode} onChange={set('pincode')} inputMode="numeric" />
            </div>
            <div className="col-md-2">
              <label className="form-label">Region<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.complainantRegion || ''} readOnly />
            </div>
            <div className="col-md-4">
              <label className="form-label">Identity Type<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.identityType} onChange={set('identityType')}>
                <option value="">-- Select Identity --</option>
                {IDENTITY_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </div>
            <div className="col-md-4">
              <label className="form-label">Identity Number<span className="req-asterisk"> *</span></label>
              <input
                className="form-control"
                maxLength={30}
                value={form.aadharNo}
                onChange={(e) => {
                  const raw = e.target.value;
                  const v = form.identityType === 'PAN' ? sanitizeAlphaNumUpper(raw, 10) : raw.toUpperCase().replace(/[^A-Z0-9\-\/ ]/g, '').slice(0, 30);
                  setForm({ ...form, aadharNo: v });
                }}
                placeholder={form.identityType === 'PAN' ? 'AAAPA1234A' : 'Enter identity number'}
              />
            </div>
            <div className="col-md-4">
              <FileUploadInput
                label={`Upload ${identityTypeLabel(form.identityType)} Photo`}
                hint={`${IMAGE_HINT}\nUploaded with duly signed.`}
                accept=".png,.jpg,.jpeg"
                sizeMB={0.5}
                preview
                type="aadhar"
                current={form.aadharPhoto}
                required
                onUpload={(path) => setForm({ ...form, aadharPhoto: path })}
              />
            </div>
          </div>
        </div>
      </div>

      {/* ===== PARTICULARS OF THE RESPONDENT ===== */}
      <div className="card mb-3">
        <div className="card-header bg-secondary text-white fw-semibold"><i className="bi bi-person-dash me-2"></i>Particulars of the Respondent</div>
        <div className="card-body">
          <div className="row g-3 mb-3">
            <div className="col-md-12">
              <label className="form-label fw-bold">Respondent is a:</label>
              <div className="radio-card-list">
                <label className="radio-card">
                  <input className="form-check-input" type="radio" name="resType" id="resMember" value="member"
                    checked={form.resType === 'member'} onChange={() => setForm({ ...form, resType: 'member' })} />
                  <span className="radio-card-label">Member</span>
                </label>
                <label className="radio-card">
                  <input className="form-check-input" type="radio" name="resType" id="resFirm" value="firm"
                    checked={form.resType === 'firm'} onChange={() => setForm({ ...form, resType: 'firm' })} />
                  <span className="radio-card-label">Firm</span>
                </label>
              </div>
            </div>
          </div>

          {form.resType === 'firm' ? (
            <div className="row g-3 mb-3">
              <div className="col-md-4">
                <label className="form-label">Firm No</label>
                <input className="form-control" value={form.firmNo} onChange={set('firmNo')} />
              </div>
              <div className="col-md-4">
                <label className="form-label">Name of Firm<span className="req-asterisk"> *</span></label>
                <input className="form-control" value={form.nameOfFirm} onChange={set('nameOfFirm')} />
              </div>
            </div>
          ) : (
            <div className="row g-3 mb-3">
              <div className="col-md-3">
                <label className="form-label">Membership Number<span className="req-asterisk"> *</span></label>
                <input className="form-control" maxLength={20} value={memberRegNo} onChange={(e) => setMemberRegNo(sanitizeAlphaNumUpper(e.target.value, 20))} />
                <small className="text-muted" style={{ fontSize: 11 }}>Please add prefix '0' (Zero) If membership no is less than 6 digit.</small>
              </div>
              <div className="col-md-2">
                <label className="form-label">CAPTCHA Image</label>
                <div className="d-flex align-items-center" style={{ minHeight: 38 }}>
                  {captcha && <img src={captcha.image} alt="CAPTCHA" height={36} style={{ cursor: 'pointer' }} onClick={loadCaptcha} title="Click to refresh" />}
                  {!captcha && <button className="btn btn-outline-secondary btn-sm" onClick={loadCaptcha} type="button">Load CAPTCHA</button>}
                </div>
              </div>
              <div className="col-md-2">
                <label className="form-label">Enter CAPTCHA</label>
                <input className="form-control" value={captchaAnswer} onChange={(e) => setCaptchaAnswer(e.target.value)} />
              </div>
              <div className="col-md-2">
                <label className="form-label">&nbsp;</label>
                <button className="btn btn-outline-secondary w-100" style={{ height: 38 }} onClick={loadCaptcha} type="button" title="Refresh CAPTCHA">
                  <i className="bi bi-arrow-clockwise me-1"></i>Refresh CAPTCHA
                </button>
              </div>
              <div className="col-md-3">
                <label className="form-label">&nbsp;</label>
                <button className="btn btn-primary w-100" style={{ height: 38 }} onClick={onGetMemberDetails} type="button" disabled={memberLookupBusy}>
                  {memberLookupBusy ? (
                    <><span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />Loading...</>
                  ) : (
                    <><i className="bi bi-search me-1"></i>Get Member Details</>
                  )}
                </button>
              </div>
            </div>
          )}

          <div className="row g-3">
            {form.resType === 'member' && (
              <>
                <div className="col-md-3">
                  <label className="form-label">Name</label>
                  <input className="form-control" value={form.resName} onChange={set('resName')} />
                </div>
                <div className="col-md-2">
                  <label className="form-label">Country Code</label>
                  <select className="form-select" value={form.resCountryCode} onChange={set('resCountryCode')}>
                    {CCODES.map((c) => <option key={c} value={c}>+{c}</option>)}
                  </select>
                </div>
                <div className="col-md-3">
                  <label className="form-label">Mobile No<span className="req-asterisk"> *</span></label>
                  <input className="form-control" value={form.resMobile} onChange={set('resMobile')} inputMode="numeric" maxLength={String(form.resCountryCode) === '91' ? 10 : 15} />
                </div>
                <div className="col-md-1">
                  <label className="form-label">STD Code</label>
                  <input className="form-control" maxLength={4} value={form.resStdCode} onChange={set('resStdCode')} inputMode="numeric" />
                </div>
                <div className="col-md-3">
                  <label className="form-label">Landline No</label>
                  <input className="form-control" maxLength={8} value={form.resLandlineNo} onChange={set('resLandlineNo')} inputMode="numeric" />
                </div>
                <div className="col-md-4">
                  <label className="form-label">Email ID</label>
                  <input type="email" className="form-control" maxLength={100} value={form.resEmail} onChange={set('resEmail')} />
                </div>
              </>
            )}
            {form.resType === 'firm' && (
              <>
                <div className="col-md-6">
                  <label className="form-label">Mobile No</label>
                  <input className="form-control" value={form.resMobile} onChange={set('resMobile')} inputMode="numeric" maxLength={10} />
                </div>
                <div className="col-md-6">
                  <label className="form-label">Firm Email ID</label>
                  <input type="email" className="form-control" maxLength={100} value={form.resEmail} onChange={set('resEmail')} />
                </div>
              </>
            )}
          </div>

          <div className="row g-3 mb-3">
            <div className="col-12">
              <h6 className="text-primary mb-0">Professional Address</h6>
            </div>
            <div className="col-md-6">
              <label className="form-label">Professional Address<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.resProfessionalAddress} onChange={set('resProfessionalAddress')} />
            </div>

            <div className="col-md-2">
              <label className="form-label">Professional State<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.firmProfStateId} onChange={onProfStateChange}>
                <option value="">--Select--</option>
                {profStates.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </div>
            <div className="col-md-2">
              <label className="form-label">Professional City<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.firmProfCityId} onChange={onProfCityChange} disabled={!form.firmProfStateId}>
                <option value="">--Select--</option>
                {profCities.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </div>
            <div className="col-md-2">
              <label className="form-label">Professional Region<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.resRegion || ''} readOnly />
            </div>
          </div>

          <div className="form-check mb-3">
            <input className="form-check-input" type="checkbox" id="sameAddr" checked={form.isChkSameAddress} onChange={onSameAddress} />
            <label className="form-check-label" htmlFor="sameAddr">Same as Professional Address</label>
          </div>

          <div className="row g-3">
            <div className="col-12">
              <h6 className="text-primary mb-0">Communication Address</h6>
            </div>
            <div className="col-md-6">
              <label className="form-label">Communication Address<span className="req-asterisk"> *</span></label>
              <input className="form-control" value={form.resCommunicationAddress} onChange={set('resCommunicationAddress')} />
            </div>
            <div className="col-md-2">
              <label className="form-label">Communication State<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.resStateId} onChange={onCommStateChange}>
                <option value="">--Select--</option>
                {commStates.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </div>
            <div className="col-md-2">
              <label className="form-label">Communication City<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={form.resCityId} onChange={set('resCityId')} disabled={!form.resStateId}>
                <option value="">--Select--</option>
                {commCities.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </div>
            <div className="col-md-2">
              <label className="form-label">Communication Region</label>
              <input className="form-control" value={form.resComRegion || ''} readOnly />
            </div>
          </div>
        </div>
      </div>

      {/* ===== PARTICULARS OF COMPLAINT ===== */}
      <div className="card mb-3">
        <div className="card-header bg-info text-white fw-semibold"><i className="bi bi-file-text me-2"></i>{isInformant ? 'Letter of Allegation' : 'Particulars of Allegations'}</div>
        <div className="card-body">
          <div className="row g-3">
            <div className="col-12">
              {!isInformant && (
                <div className="small text-muted mb-2">
                  <span className="text-danger">*</span> Enter a remark <strong>OR</strong> upload a file (at least one is mandatory; both are allowed).
                </div>
              )}
              <label className="form-label">{isInformant ? 'Letter of Allegation' : 'Particulars of Allegations'}</label>
              <textarea className="form-control" rows={6} value={form.briefStatement}
                onChange={(e) => setForm({ ...form, briefStatement: e.target.value })}
                placeholder={isInformant ? 'Enter letter of allegation' : 'Enter particulars of allegations'} />
              <div className="fw-bold my-2 text-center">OR</div>
              <div>
                <FileUploadInput label={isInformant ? 'Letter of Allegation (Upload File)' : 'Particulars of Allegations (Upload File)'} hint={`Uploaded with duly signed.\n${PDF_HINT}`}
                  accept=".pdf" sizeMB={10}
                  current={form.briefAttachment} onUpload={(path) => setForm({ ...form, briefAttachment: path })} />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ===== INTERNAL WORKSHEET ===== */}
      {isInformant && (
        <div className="card mb-3">
          <div className="card-header bg-warning text-dark fw-semibold"><i className="bi bi-clipboard-check me-2"></i>Internal Worksheet</div>
          <div className="card-body">
            <div className="row g-3">
              <div className="col-md-6">
                <FileUploadInput
                  label="Attach Internal Worksheet"
                  hint={"(Each file should be less than 15 MB) (.pdf, .doc, .docx, .xls, .xlsx file format supported)"}
                  accept=".pdf,.doc,.docx,.xls,.xlsx"
                  sizeMB={15}
                  type="worksheet"
                  current={form.internalWorksheet}
                  onUpload={(path) => setForm({ ...form, internalWorksheet: path })}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===== PERSONS HAVING KNOWLEDGE OF FACTS ===== */}
      {!isInformant && (
      <div className="card mb-3">
        <div className="card-header bg-dark text-white fw-semibold"><i className="bi bi-people me-2"></i>Name of person who have knowledge of the facts of the case</div>
        <div className="card-body">
          <div className="row g-3 mb-2">
            <div className="col-md-3">
              <label className="form-label">Name of Person</label>
              <input className="form-control" value={personName} onChange={(e) => setPersonName(e.target.value)} />
            </div>
            <div className="col-md-3">
              <label className="form-label">Mobile No.</label>
              <input className="form-control" maxLength={10} inputMode="numeric" value={personMobile} onChange={(e) => setPersonMobile(sanitizeDigits(e.target.value, 15))} />
            </div>
            <div className="col-md-3">
              <label className="form-label">Email ID</label>
              <input type="email" className="form-control" maxLength={100} value={personEmail} onChange={(e) => setPersonEmail(e.target.value.trim())} />
            </div>
            <div className="col-md-3 d-flex align-items-end">
              <button className="btn btn-success btn-sm" onClick={onPersonAdd} type="button"><i className="bi bi-plus-circle me-1"></i>Save</button>
            </div>
          </div>
          <p className="small text-muted mb-3" style={{ fontSize: 12 }}>Please click the save button to store one or more person.</p>
          {persons.length > 0 && (
            <table className="table table-sm table-bordered">
              <thead><tr><th>Name of Person</th><th>Mobile No.</th><th>Email ID</th><th>Action</th></tr></thead>
              <tbody>
                {persons.map((p, i) => (
                  <tr key={i}>
                    <td>{p.personName}</td><td>{p.personMobile}</td><td>{p.personEmail}</td>
                    <td><button className="btn btn-danger btn-sm" onClick={() => setPersons(persons.filter((_, j) => j !== i))} type="button">Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      )}

      {/* ===== MISCONDUCT SCHEDULE ===== */}
      <div className="card mb-3">
        <div className="card-header bg-danger text-white fw-semibold"><i className="bi bi-list-check me-2"></i>The alleged misconduct falls under :</div>
        <div className="card-body">
          <div className="row g-3 mb-2">
            <div className="col-md-3">
              <label className="form-label">Schedule Number<span className="req-asterisk"> *</span></label>
              <select className="form-select" value={scheduleItem.schedule} onChange={onScheduleChange}>
                <option value="">--Select--</option>
                <option value={NOT_KNOWN_SCHEDULE}>Not Known</option>
                {schedules.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </div>
            {scheduleItem.schedule !== NOT_KNOWN_SCHEDULE && (
              <>
                <div className="col-md-3">
                  <label className="form-label">Part Number<span className="req-asterisk"> *</span></label>
                  <select className="form-select" value={scheduleItem.partNo} onChange={onPartChange} disabled={!scheduleItem.schedule}>
                    <option value="">--Select--</option>
                    {parts.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                  </select>
                </div>
                <div className="col-md-3">
                  <label className="form-label">Item No<span className="req-asterisk"> *</span></label>
                  <select className="form-select" value={scheduleItem.itemNo} onChange={(e) => setScheduleItem({ ...scheduleItem, itemNo: e.target.value })} disabled={!scheduleItem.partNo}>
                    <option value="">--Select--</option>
                    {items.map((i) => <option key={i.value} value={i.value}>{i.label}</option>)}
                  </select>
                </div>
                <div className="col-md-3">
                  <label className="form-label">Misconduct Date</label>
                  <input type="date" className="form-control" max={toDateInput(new Date())} value={scheduleItem.misconductDate} onChange={(e) => setScheduleItem({ ...scheduleItem, misconductDate: e.target.value })} />
                </div>
              </>
            )}
          </div>
          <div className="row g-3">
            {scheduleItem.schedule !== NOT_KNOWN_SCHEDULE && (
              <>
                <div className="col-md-3">
                  <label className="form-label">Misconduct Period Date From</label>
                  <input type="date" className="form-control" max={toDateInput(new Date())} value={scheduleItem.misconductDateFrom} onChange={(e) => setScheduleItem({ ...scheduleItem, misconductDateFrom: e.target.value })} />
                </div>
                <div className="col-md-3">
                  <label className="form-label">Misconduct Period Date To</label>
                  <input type="date" className="form-control" max={toDateInput(new Date())} value={scheduleItem.misconductDateTo} onChange={(e) => setScheduleItem({ ...scheduleItem, misconductDateTo: e.target.value })} />
                </div>
              </>
            )}
            <div className="col-md-3 d-flex align-items-end">
              <button className="btn btn-success btn-sm" onClick={onScheduleAdd} type="button"><i className="bi bi-plus-circle me-1"></i>Save</button>
            </div>
          </div>
          <p className="small text-muted mb-3" style={{ fontSize: 12 }}>Please click the save button to store one or more allegation information.</p>
          {scheduleList.length > 0 && (
            <table className="table table-sm table-bordered">
              <thead><tr><th>Schedule Number</th><th>Part Number</th><th>Item No</th><th>Misconduct Date</th><th>From</th><th>To</th><th>Action</th></tr></thead>
              <tbody>
                {scheduleList.map((s, i) => (
                  <tr key={i}>
                    <td>{s.scheduleName}</td><td>{s.partLabel}</td><td>{s.itemLabel}</td>
                    <td>{s.misconductDate}</td><td>{s.misconductDateFrom || '-'}</td><td>{s.misconductDateTo || '-'}</td>
                    <td><button className="btn btn-danger btn-sm" onClick={() => setScheduleList(scheduleList.filter((_, j) => j !== i))} type="button">Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {!isInformant && (
      <div className="card mb-3">
        <div className="card-header bg-success text-white fw-semibold d-flex justify-content-between align-items-center">
          <span><i className="bi bi-credit-card me-2"></i>Payment Details</span>
          {!isGovType && !isSubSO && (
            <a
              className="btn btn-light btn-sm"
              href={`/payment?amount=${encodeURIComponent(form.taxableAmount || '2950')}`}
              target="_blank"
              rel="noreferrer"
            >
              <i className="bi bi-box-arrow-up-right me-1"></i>Pay Online
            </a>
          )}
        </div>
        <div className="card-body">
          {isGovType ? (
            <p className="text-muted mb-0">Payment is exempted for Government/Regulatory Agency complaints.</p>
          ) : (
            <div className="row g-3">
              <div className="col-md-3">
                <label className="form-label">Mode of Payment<span className="req-asterisk"> *</span></label>
                <select className="form-select" value={form.paymentMode} onChange={set('paymentMode')}>
                  <option value="">--Select--</option>
                  {paymentModes.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </div>
              <div className="col-md-3">
                <label className="form-label">Payment Date<span className="req-asterisk"> *</span></label>
                <input type="date" className="form-control" value={form.paymentDate} onChange={set('paymentDate')} />
              </div>
              <div className="col-md-3">
                <label className="form-label">Transaction Reference No</label>
                <input className="form-control" value={form.transRefNo} onChange={set('transRefNo')} />
              </div>
              <div className="col-md-3">
                <label className="form-label">GST Number</label>
                <input className="form-control" maxLength={15} value={form.gstinNo} onChange={set('gstinNo')} />
              </div>
              <div className="col-md-3">
                <label className="form-label">Instrument Number</label>
                <input className="form-control" value={form.instrumentNo} onChange={set('instrumentNo')} />
              </div>
              <div className="col-md-3">
                <label className="form-label">Instrument Date</label>
                <input type="date" className="form-control" value={form.instrumentDate} onChange={set('instrumentDate')} />
              </div>
              <div className="col-md-2">
                <label className="form-label">Taxable Amount<span className="req-asterisk"> *</span></label>
                <input type="number" className="form-control" value={form.taxableAmount} onChange={set('taxableAmount')} />
              </div>
              <div className="col-md-2">
                <label className="form-label">GST Type</label>
                <select className="form-select" value={form.gstType} onChange={set('gstType')}>
                  <option value="CGST&SGST">CGST & SGST</option>
                  <option value="IGST">IGST</option>
                </select>
              </div>
              <div className="col-md-2">
                <label className="form-label">Tax Rate<span className="req-asterisk"> *</span></label>
                <input type="number" className="form-control" value={form.taxRate} onChange={set('taxRate')} readOnly />
              </div>
            </div>
          )}
        </div>
      </div>
      )}

      {/* ===== DOCUMENT / EVIDENCE ===== */}
      <div className="card mb-3">
        <div className="card-header bg-dark text-white fw-semibold"><i className="bi bi-paperclip me-2"></i>Document and Attachment</div>
        <div className="card-body">
          <h6 className="text-primary mb-3">Document/Evidence</h6>
          <div className="row g-3 mb-2">
            <div className="col-md-4">
              <label className="form-label">Document/Evidence Name</label>
              <input className="form-control" value={docName} onChange={(e) => setDocName(e.target.value)} placeholder="e.g. Signed complaint, Email evidence..." />
            </div>
            <div className="col-md-5">
              <FileUploadInput label="Attach Document" hint={DOC_HINT} accept=".pdf" sizeMB={15} multiple onUploadMany={onDocsAddMany} onUpload={onDocAdd} />
            </div>
          </div>
          {docs.length > 0 && (
            <table className="table table-sm table-bordered">
              <thead><tr><th>Document/Evidence Name</th><th>File</th><th>Action</th></tr></thead>
              <tbody>
                {docs.map((d, i) => (
                  <tr key={i}>
                    <td>{d.documentId}</td><td>{d.fileName}</td>
                    <td><button className="btn btn-danger btn-sm" onClick={() => setDocs(docs.filter((_, j) => j !== i))} type="button">Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* ===== AUDIO / VIDEO EVIDENCE ===== */}
      {!isInformant && (
        <div className="card mb-3">
          <div className="card-header bg-dark text-white fw-semibold"><i className="bi bi-camera-video me-2"></i>Audio/Video Evidence</div>
          <div className="card-body">
            <div className="mb-3">
              <label className="form-label fw-semibold mb-1">Do you want to submit audio/video evidence?</label>
              <div className="radio-card-list">
                <label className="radio-card">
                  <input
                    className="form-check-input"
                    type="radio"
                    name="isAudioVideo"
                    value="1"
                    checked={isAudioVideo === '1'}
                    onChange={() => onAudioVideoChange('1')}
                  />
                  <span className="radio-card-label">Yes</span>
                </label>
                <label className="radio-card">
                  <input
                    className="form-check-input"
                    type="radio"
                    name="isAudioVideo"
                    value="0"
                    checked={isAudioVideo === '0'}
                    onChange={() => onAudioVideoChange('0')}
                  />
                  <span className="radio-card-label">No</span>
                </label>
              </div>
            </div>
            {isAudioVideo === '1' && (
              <div className="row g-3">
                <div className="col-md-5">
                  <FileUploadInput
                    label="Attach Audio/Video File"
                    hint="(Each file should be less than 15 MB) (.mp3, .wav, .m4a, .aac, .mp4, .mov, .avi, .mkv, .webm file formats supported)"
                    accept=".mp3,.wav,.m4a,.aac,.ogg,.mp4,.mov,.avi,.mkv,.webm"
                    sizeMB={15}
                    multiple
                    type="audiovideo"
                    onUploadMany={onAudioVideoAdd}
                  />
                  <div className="form-text">You can upload multiple audio/video files.</div>
                </div>
                <div className="col-12">
                  {audioVideo.length > 0 && (
                    <table className="table table-sm table-bordered mb-0">
                      <thead><tr><th>File</th><th>Action</th></tr></thead>
                      <tbody>
                        {audioVideo.map((a, i) => (
                          <tr key={i}>
                            <td>{a.fileName || a.attachment}</td>
                            <td><button className="btn btn-danger btn-sm" onClick={() => setAudioVideo(audioVideo.filter((_, j) => j !== i))} type="button">Delete</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                <div className="col-12 mt-2">
                  <label className="form-label fw-semibold mb-1">Do you want to attach a Digital Evidence Certificate?</label>
                  <div className="form-text text-danger mb-2" style={{ fontSize: '0.9rem' }}>
                    No electronic record, including any audio or video recording, shall be taken on record or relied upon in evidence unless accompanied by a certificate conforming to the requirements of Section 63 of the Bharatiya Sakshya Adhiniyam, 2023.
                  </div>
                  <div className="radio-card-list">
                    <label className="radio-card">
                      <input
                        className="form-check-input"
                        type="radio"
                        name="wantsDigitalCert"
                        value="1"
                        checked={wantsDigitalCert === '1'}
                        onChange={() => setWantsDigitalCert('1')}
                      />
                      <span className="radio-card-label">Yes</span>
                    </label>
                    <label className="radio-card">
                      <input
                        className="form-check-input"
                        type="radio"
                        name="wantsDigitalCert"
                        value="0"
                        checked={wantsDigitalCert === '0'}
                        onChange={() => { setWantsDigitalCert('0'); setDigitalEvidenceCert(''); }}
                      />
                      <span className="radio-card-label">No</span>
                    </label>
                  </div>
                </div>

                {wantsDigitalCert === '1' && (
                  <div className="col-md-5">
                    <FileUploadInput
                      label="Attach Digital Evidence Certificate"
                      hint={`${PDF_HINT} (max 10 MB)`}
                      accept=".pdf"
                      sizeMB={10}
                      type="digicert"
                      onUploadMany={onDigitalCertAdd}
                      onUpload={(p) => setDigitalEvidenceCert(p)}
                      current={digitalEvidenceCert}
                    />
                    {digitalEvidenceCert && (
                      <div className="form-text">
                        Selected: {String(digitalEvidenceCert).split(/[\\/]/).pop()}{' '}
                        <button type="button" className="btn btn-link btn-sm text-danger p-0 align-baseline" onClick={() => setDigitalEvidenceCert('')}>Remove</button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===== VERIFICATION (not shown on the information form) ===== */}
      {!isInformant && (
      <div className="card mb-3">
        <div className="card-header bg-primary text-white fw-semibold"><i className="bi bi-patch-check me-2"></i>Verification</div>
        <div className="card-body">
          <p className="mb-3">
            I, <strong>{form.name || '________________'}</strong>, the {isInformant ? 'informant' : 'complainant'}, do hereby declare that what is stated above is true to the best of my information and belief.
          </p>
          <div className="row g-3">
            <div className="col-md-3">
              <label className="form-label">Verified Date<span className="req-asterisk"> *</span></label>
              <input
                type="date"
                className="form-control"
                value={form.verificationDate}
                readOnly={!isSubSO && !isInformant}
                onChange={isSubSO || isInformant ? (e) => setForm({ ...form, verificationDate: e.target.value }) : undefined}
              />
              <div className="form-text">{isSubSO || isInformant ? 'Enter verified date' : "Auto-filled with today's date on submission"}</div>
            </div>
            <div className="col-md-3">
              <label className="form-label">Place<span className="req-asterisk"> *</span></label>
              <input
                className="form-control"
                value={form.verificationPlace}
                readOnly={!isSubSO && !isInformant}
                placeholder={isSubSO || isInformant ? 'Enter place' : 'Auto from city'}
                onChange={isSubSO || isInformant ? (e) => setForm({ ...form, verificationPlace: e.target.value }) : undefined}
              />
              <div className="form-text">{isSubSO || isInformant ? 'Enter verified place' : 'Auto-filled from professional city'}</div>
            </div>
            <div className="col-md-4">
              <FileUploadInput
                label={isSubSO || isInformant ? 'Upload Informant Signature (Optional)' : 'Upload Complainant Signature'}
                hint={`(File Size should be less than ${SIGNATURE_MAX_MB} MB) (.png, .jpg, .jpeg file format supported)\n${isSubSO || isInformant ? 'Optional for offline submission.' : 'Uploaded with duly signed.'}`}
                accept=".png,.jpg,.jpeg" sizeMB={SIGNATURE_MAX_MB} required={!isSubSO && !isInformant} preview type="signature"
                current={form.complaintantSignature} onUpload={(path) => setForm({ ...form, complaintantSignature: path })} />
            </div>
            {isSubSO && !isInformant && (
              <div className="col-md-5">
                <FileUploadInput
                  label="Upload Signed Form I Copy"
                  hint="Upload signed Form I copy (PDF, JPG, PNG; max 10 MB)"
                  accept=".pdf,.png,.jpg,.jpeg" sizeMB={10} type="other"
                  current={form.signedFormICopy}
                  onUpload={(path) => setForm({ ...form, signedFormICopy: path })} />
              </div>
            )}
          </div>
          <div className="d-flex justify-content-between align-items-end flex-wrap gap-3 mt-3">
            <p className="mb-0">
              Verified today the <strong>{vp.day}</strong> day of <strong>{vp.month}</strong>, <strong>{vp.year}</strong> at <strong>{form.verificationPlace || '________'}</strong>.
            </p>
            <div className="text-center">
              <ImagePreview src={form.complaintantSignature} width={150} height={60} placeholder="Signature" />
              <div className="small fw-semibold mt-1">Signature of {isInformant ? 'Informant' : 'Complainant'}</div>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* ===== HARD COPY DISCLAIMER (online Form I) ===== */}
      {requiresHardCopyDisclaimer && (
        <div className="card mb-3 border-warning">
          <div className="card-body bg-warning bg-opacity-10">
            <div className="fw-semibold mb-2">Submission of Hardcopy of Form-I<span className="req-asterisk"> *</span></div>
            <p className="mb-3">{HARD_COPY_DISCLAIMER}</p>
            <div className="form-check">
              <input
                className="form-check-input"
                type="checkbox"
                id="hardCopyDisclaimer"
                checked={disclaimerAccepted}
                onChange={(e) => setDisclaimerAccepted(e.target.checked)}
              />
              <label className="form-check-label fw-semibold" htmlFor="hardCopyDisclaimer">
                I have read and understood the above disclaimer
              </label>
            </div>
          </div>
        </div>
      )}

      {/* ===== SUBMIT ===== */}
      <div className="d-flex gap-3 mb-2">
        <button className="btn btn-primary btn-lg" disabled={busy} onClick={() => handleSubmit(false)} type="button">
          {busy
            ? <><span className="spinner-border spinner-border-sm me-2"></span>Submitting...</>
            : <><i className="bi bi-send me-2"></i>{isInformant ? 'Submit Information' : (isEdit && !isDraftComplaint ? 'Submit Edited Complaint' : isSubSO ? 'Submit Offline Complaint' : 'Submit Complaint')}</>}
        </button>
        {(!isEdit || isDraftComplaint) && (
          <button className="btn btn-outline-secondary btn-lg" disabled={busy} onClick={() => handleSubmit(true)} type="button">
            <i className="bi bi-save me-2"></i>Save as Draft
          </button>
        )}
      </div>
      {(!isEdit || isDraftComplaint) && (
        <div className="text-muted small mb-5">
          Saved drafts appear in {isInformant ? 'Information Register > Drafts' : 'My Complaints > Drafts'}, where you can resume and submit them.
        </div>
      )}
    </div>
  );
}