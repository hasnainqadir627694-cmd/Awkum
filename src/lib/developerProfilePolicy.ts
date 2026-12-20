export interface DeveloperProfileImage {
  url: string;
  publicId: string;
}

export interface DeveloperCustomLink {
  label: string;
  url: string;
}

export interface DeveloperSocialLinks {
  github?: string;
  portfolio?: string;
  linkedin?: string;
  other?: DeveloperCustomLink[];
}

export type TeamMemberStatus = 'draft' | 'published' | 'archived';

/**
 * Private Master-Admin-only source record stored in `developerTeamMembers/{memberId}`.
 * Contains editorial workflow state and audit metadata that must NEVER be exposed to students.
 */
export interface DeveloperTeamMemberSource {
  id: string;
  name: string;
  role: string;
  bio: string;
  photoUrl: string;
  altText: string;
  socialUrl?: string;
  displayOrder: number;
  status: TeamMemberStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  archivedAt?: string;
  archivedBy?: string;
}

/**
 * Explicit allowlist projection stored inside `appConfig/developerProfile.teamMembers`.
 * Strictly limited to published team member display fields safe for authenticated students.
 */
export interface PublicDeveloperTeamMember {
  id: string;
  name: string;
  role: string;
  bio: string;
  photoUrl: string;
  altText: string;
  displayOrder: number;
  socialUrl?: string;
}

export type DeveloperTeamMember = PublicDeveloperTeamMember;

export interface DeveloperProfileData {
  fullName: string;
  professionalTitle: string;
  education: string;
  semester: string;
  academicBackground: string;
  biography: string;
  personalityTraits: string[];
  interests: string[];
  philosophy: string;
  institution?: string;
  location?: string;
  customQuote?: string;
  achievements?: string[];
  socialLinks?: DeveloperSocialLinks;
  teamMembers?: PublicDeveloperTeamMember[];
  profileImage: DeveloperProfileImage | null;
  published: boolean;
  updatedAt: string;
  updatedBy: string;
}

export const DEVELOPER_PROFILE_COLLECTION = 'appConfig';
export const DEVELOPER_PROFILE_DOC_ID = 'developerProfile';
export const DEVELOPER_TEAM_MEMBERS_COLLECTION = 'developerTeamMembers';
export const MAX_TEAM_MEMBERS = 30;
export const DEFAULT_DEVELOPER_PORTFOLIO_URL = 'https://qadir-studio.web.app';
export const STATIC_DEVELOPER_PORTRAIT_PATH = '/assets/developer-portrait.jpg';
export const TEAM_MEMBER_UPLOAD_FOLDER = 'awkum_classhub/team_members';

export const INITIAL_DEVELOPER_PROFILE: DeveloperProfileData = {
  fullName: 'HASNAIN QADIR',
  professionalTitle: 'Developer & Creator of AWKUM ClassHub',
  education: 'BS Software Engineering Student',
  semester: '1st Semester',
  academicBackground: 'Biology',
  biography:
    'An introverted, curious and detail-oriented individual who enjoys transforming ideas into meaningful digital experiences. Passionate about software development, modern UI/UX design, creative problem-solving and building useful products.',
  personalityTraits: [
    'Introverted by nature',
    'Thoughtful and observant',
    'Creative thinker',
    'Detail-oriented',
    'Perfectionist mindset',
    'Curious learner',
    'Independent problem solver',
    'Focused on continuous improvement',
  ],
  interests: [
    'Programming and software development',
    'UI/UX and modern interface design',
    'Creative concepts and visual design',
    'Music',
    'Sketching and developing new ideas',
    'Building practical digital products',
  ],
  philosophy: 'Think deeply. Design thoughtfully. Build something meaningful.',
  institution: '',
  location: '',
  customQuote: '',
  achievements: [],
  socialLinks: {
    github: '',
    portfolio: DEFAULT_DEVELOPER_PORTFOLIO_URL,
    linkedin: '',
    other: [],
  },
  teamMembers: [],
  profileImage: null,
  published: true,
  updatedAt: '',
  updatedBy: '',
};

/**
 * Validates that a link uses safe http(s) protocol only.
 * Rejects javascript:, data:, vbscript:, file:, and blob: URLs.
 */
export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Strict HTTPS URL validator for approved team member public links.
 * Rejects non-HTTPS schemes, embedded credentials, localhost, and raw IP hosts.
 */
export function isApprovedPublicSocialUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local')) return false;
    if (!host.includes('.')) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates that a photograph URL points strictly to HTTPS Cloudinary image delivery
 * (`https://res.cloudinary.com/<cloudName>/image/upload/...`).
 * Rejects http:, data:, javascript:, relative paths, or unapproved external hosts on writes.
 */
export function isApprovedCloudinaryUrl(
  rawUrl: string | null | undefined,
  expectedCloudName?: string
): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.length > 500) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'res.cloudinary.com') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname.includes('..')) return false;
    const match = parsed.pathname.match(/^\/([a-zA-Z0-9_-]+)\/image\/upload\/(.+)$/);
    if (!match) return false;
    const cloudName = match[1];
    const assetTail = match[2];
    if (!cloudName || !assetTail || assetTail.endsWith('/')) return false;
    if (expectedCloudName && cloudName.toLowerCase() !== expectedCloudName.trim().toLowerCase()) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates readable team member image sources in public display (approved Cloudinary URL,
 * or safe static `/assets/` path strictly for backward-compatible legacy docs).
 */
export function isSafeTeamImageUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  if (isApprovedCloudinaryUrl(trimmed)) return true;
  if (
    (trimmed.startsWith('/assets/') || trimmed.startsWith('/images/')) &&
    !trimmed.includes('..') &&
    !trimmed.startsWith('//')
  ) {
    return true;
  }
  return false;
}

export function normalizeOptionalTeamImageUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  return isSafeTeamImageUrl(trimmed) ? trimmed.slice(0, 500) : '';
}

export function normalizeOptionalHttpUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  return isSafeHttpUrl(trimmed) ? trimmed : '';
}

export function sanitizeStringList(
  items: readonly string[] | null | undefined,
  maxItems: number,
  maxLength: number
): string[] {
  if (!Array.isArray(items)) return [];
  const result: string[] = [];
  for (const item of items) {
    const cleaned = String(item || '').trim().slice(0, maxLength);
    if (cleaned) {
      result.push(cleaned);
    }
    if (result.length >= maxItems) break;
  }
  return result;
}

export function sanitizeTeamMemberId(rawId: unknown): string {
  return String(rawId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
}

export function clonePublicTeamMembers(
  members: readonly PublicDeveloperTeamMember[] | null | undefined
): PublicDeveloperTeamMember[] {
  if (!Array.isArray(members)) return [];
  return members.map((m, idx) => ({
    id: sanitizeTeamMemberId(m.id) || `member-${idx + 1}`,
    name: String(m.name || ''),
    role: String(m.role || ''),
    bio: String(m.bio || ''),
    photoUrl: String(m.photoUrl || ''),
    altText: String(m.altText || ''),
    displayOrder:
      typeof m.displayOrder === 'number' && Number.isInteger(m.displayOrder) && m.displayOrder >= 0
        ? m.displayOrder
        : idx,
    ...(m.socialUrl ? { socialUrl: String(m.socialUrl) } : {}),
  }));
}

export interface TeamMemberInputPayload {
  id?: string;
  name?: string;
  role?: string;
  bio?: string;
  photoUrl?: string;
  altText?: string;
  socialUrl?: string;
  displayOrder?: number | string;
  status?: TeamMemberStatus | string;
}

export interface TeamMemberValidationResult {
  valid: boolean;
  errors: string[];
  sanitized: {
    id: string;
    name: string;
    role: string;
    bio: string;
    photoUrl: string;
    altText: string;
    socialUrl: string;
    displayOrder: number;
    status: TeamMemberStatus;
  };
}

/**
 * Strict validator for Master Admin creating/updating a team member.
 * Enforces non-empty name & role, bounded bio/altText, non-negative integer displayOrder,
 * approved HTTPS Cloudinary photoUrl (or empty), approved HTTPS socialUrl (or empty),
 * and valid editorial status.
 */
export function validateAndSanitizeTeamMemberInput(
  input: TeamMemberInputPayload | null | undefined,
  options?: { expectedCloudName?: string; fallbackOrder?: number }
): TeamMemberValidationResult {
  const errors: string[] = [];
  const raw = input && typeof input === 'object' ? input : {};

  const id = sanitizeTeamMemberId(raw.id);
  const name = String(raw.name ?? '').trim().slice(0, 120);
  if (!name) {
    errors.push('Team member full name is required.');
  }

  const role = String(raw.role ?? '').trim().slice(0, 140);
  if (!role) {
    errors.push('Team member designation / role is required.');
  }

  const bio = String(raw.bio ?? '').trim().slice(0, 600);
  const altText = String(raw.altText ?? '').trim().slice(0, 180);

  const rawPhoto = String(raw.photoUrl ?? '').trim();
  let photoUrl = '';
  if (rawPhoto) {
    if (!isApprovedCloudinaryUrl(rawPhoto, options?.expectedCloudName)) {
      errors.push(
        'Photograph URL must be a valid HTTPS Cloudinary image URL uploaded through the team portrait uploader.'
      );
    } else {
      photoUrl = rawPhoto.slice(0, 500);
    }
  }

  const rawSocial = String(raw.socialUrl ?? '').trim();
  let socialUrl = '';
  if (rawSocial) {
    if (!isApprovedPublicSocialUrl(rawSocial)) {
      errors.push('Public profile link must be a valid https:// URL.');
    } else {
      socialUrl = rawSocial.slice(0, 300);
    }
  }

  let displayOrder = options?.fallbackOrder ?? 0;
  if (raw.displayOrder !== undefined && raw.displayOrder !== null && raw.displayOrder !== '') {
    const num =
      typeof raw.displayOrder === 'number'
        ? raw.displayOrder
        : Number(String(raw.displayOrder).trim());
    if (!Number.isInteger(num) || num < 0 || num > 9999) {
      errors.push('Display order must be a whole number between 0 and 9999.');
    } else {
      displayOrder = num;
    }
  }

  const rawStatus = String(raw.status ?? 'draft').trim().toLowerCase();
  let status: TeamMemberStatus = 'draft';
  if (rawStatus === 'draft' || rawStatus === 'published' || rawStatus === 'archived') {
    status = rawStatus;
  } else {
    errors.push('Status must be draft, published, or archived.');
  }

  return {
    valid: errors.length === 0,
    errors,
    sanitized: {
      id,
      name,
      role,
      bio,
      photoUrl,
      altText,
      socialUrl,
      displayOrder,
      status,
    },
  };
}

/**
 * Constructs an explicit allowlist public projection from a private source record.
 * Draft and archived members always return null; private/audit metadata is never copied.
 */
export function projectPublicTeamMember(
  source: DeveloperTeamMemberSource
): PublicDeveloperTeamMember | null {
  if (!source || source.status !== 'published') {
    return null;
  }
  const name = String(source.name || '').trim().slice(0, 120);
  const role = String(source.role || '').trim().slice(0, 140);
  if (!name || !role) return null;

  const photoUrl = isApprovedCloudinaryUrl(source.photoUrl)
    ? source.photoUrl.trim().slice(0, 500)
    : isSafeTeamImageUrl(source.photoUrl)
    ? source.photoUrl.trim().slice(0, 500)
    : '';
  const altText =
    String(source.altText || '').trim().slice(0, 180) || `${name} — ${role}`;
  const socialUrl = isApprovedPublicSocialUrl(source.socialUrl)
    ? source.socialUrl!.trim().slice(0, 300)
    : undefined;

  return {
    id: sanitizeTeamMemberId(source.id) || 'member',
    name,
    role,
    bio: String(source.bio || '').trim().slice(0, 600),
    photoUrl,
    altText,
    displayOrder:
      Number.isInteger(source.displayOrder) && source.displayOrder >= 0
        ? source.displayOrder
        : 0,
    ...(socialUrl ? { socialUrl } : {}),
  };
}

/**
 * Builds the deterministically sorted allowlist array stored in `appConfig/developerProfile.teamMembers`.
 */
export function buildSortedPublicTeamProjection(
  sources: readonly DeveloperTeamMemberSource[]
): PublicDeveloperTeamMember[] {
  const publishedSources = sources
    .filter((m) => m && m.status === 'published')
    .slice()
    .sort((a, b) => {
      if (a.displayOrder !== b.displayOrder) {
        return a.displayOrder - b.displayOrder;
      }
      const createdCmp = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      if (createdCmp !== 0) return createdCmp;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

  const projected: PublicDeveloperTeamMember[] = [];
  for (const item of publishedSources) {
    const clean = projectPublicTeamMember(item);
    if (clean) {
      projected.push(clean);
    }
    if (projected.length >= MAX_TEAM_MEMBERS) break;
  }
  return projected;
}

/**
 * Sorts private source team members for the Master Admin workspace.
 */
export function sortAdminTeamMembers(
  sources: readonly DeveloperTeamMemberSource[]
): DeveloperTeamMemberSource[] {
  return sources.slice().sort((a, b) => {
    if (a.displayOrder !== b.displayOrder) {
      return a.displayOrder - b.displayOrder;
    }
    const createdCmp = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    if (createdCmp !== 0) return createdCmp;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

/**
 * Parses a private `developerTeamMembers/{id}` Firestore document into typed `DeveloperTeamMemberSource`.
 */
export function parsePrivateTeamMemberDoc(
  docId: string,
  raw: Record<string, unknown> | null | undefined
): DeveloperTeamMemberSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeTeamMemberId(raw.id || docId);
  if (!id) return null;

  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 120) : '';
  const role = typeof raw.role === 'string' ? raw.role.trim().slice(0, 140) : '';
  if (!name || !role) return null;

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'draft';
  const status: TeamMemberStatus =
    rawStatus === 'published' || rawStatus === 'archived' ? rawStatus : 'draft';

  const displayOrder =
    typeof raw.displayOrder === 'number' && Number.isInteger(raw.displayOrder) && raw.displayOrder >= 0
      ? raw.displayOrder
      : 0;

  return {
    id,
    name,
    role,
    bio: typeof raw.bio === 'string' ? raw.bio.trim().slice(0, 600) : '',
    photoUrl: typeof raw.photoUrl === 'string' ? normalizeOptionalTeamImageUrl(raw.photoUrl) : '',
    altText: typeof raw.altText === 'string' ? raw.altText.trim().slice(0, 180) : '',
    socialUrl:
      typeof raw.socialUrl === 'string' && isApprovedPublicSocialUrl(raw.socialUrl)
        ? raw.socialUrl.trim().slice(0, 300)
        : '',
    displayOrder,
    status,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : '',
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
    ...(typeof raw.archivedAt === 'string' && raw.archivedAt ? { archivedAt: raw.archivedAt } : {}),
    ...(typeof raw.archivedBy === 'string' && raw.archivedBy ? { archivedBy: raw.archivedBy } : {}),
  };
}

/**
 * Safely parses `appConfig/developerProfile.teamMembers` using an explicit allowlist.
 * Supports canonical projection items as well as older legacy shapes (`fullName`, `roleTitle`, `imageUrl`),
 * while defensively dropping any unpublished (`draft` / `archived`) entries or private fields.
 */
export function parsePublicTeamProjection(rawList: unknown): PublicDeveloperTeamMember[] {
  if (!Array.isArray(rawList)) return [];
  const parsed: PublicDeveloperTeamMember[] = [];

  for (let i = 0; i < Math.min(rawList.length, MAX_TEAM_MEMBERS); i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;

    // Defensive guard: never display draft or archived items on public surface even if legacy doc had status
    if (typeof obj.status === 'string') {
      const s = obj.status.trim().toLowerCase();
      if (s && s !== 'published') continue;
    }

    const nameRaw =
      typeof obj.name === 'string'
        ? obj.name
        : typeof obj.fullName === 'string'
        ? obj.fullName
        : '';
    const name = nameRaw.trim().slice(0, 120);
    if (!name) continue;

    const roleRaw =
      typeof obj.role === 'string'
        ? obj.role
        : typeof obj.roleTitle === 'string'
        ? obj.roleTitle
        : '';
    const role = roleRaw.trim().slice(0, 140) || 'Team Member';

    const bio = typeof obj.bio === 'string' ? obj.bio.trim().slice(0, 600) : '';
    const rawPhoto =
      typeof obj.photoUrl === 'string'
        ? obj.photoUrl
        : typeof obj.imageUrl === 'string'
        ? obj.imageUrl
        : '';
    const photoUrl = normalizeOptionalTeamImageUrl(rawPhoto);
    const altText =
      typeof obj.altText === 'string' && obj.altText.trim()
        ? obj.altText.trim().slice(0, 180)
        : `${name} — ${role}`;
    const socialUrl =
      typeof obj.socialUrl === 'string' && isApprovedPublicSocialUrl(obj.socialUrl)
        ? obj.socialUrl.trim().slice(0, 300)
        : undefined;
    const displayOrder =
      typeof obj.displayOrder === 'number' && Number.isInteger(obj.displayOrder) && obj.displayOrder >= 0
        ? obj.displayOrder
        : i;
    const id = sanitizeTeamMemberId(obj.id) || `member-${i + 1}`;

    parsed.push({
      id,
      name,
      role,
      bio,
      photoUrl,
      altText,
      displayOrder,
      ...(socialUrl ? { socialUrl } : {}),
    });
  }

  return parsed.sort((a, b) => {
    if (a.displayOrder !== b.displayOrder) return a.displayOrder - b.displayOrder;
    return a.id.localeCompare(b.id);
  });
}

export function cloneDeveloperProfile(profile: DeveloperProfileData): DeveloperProfileData {
  return {
    fullName: profile.fullName,
    professionalTitle: profile.professionalTitle,
    education: profile.education,
    semester: profile.semester,
    academicBackground: profile.academicBackground,
    biography: profile.biography,
    personalityTraits: [...profile.personalityTraits],
    interests: [...profile.interests],
    philosophy: profile.philosophy,
    institution: profile.institution || '',
    location: profile.location || '',
    customQuote: profile.customQuote || '',
    achievements: [...(profile.achievements || [])],
    socialLinks: {
      github: profile.socialLinks?.github || '',
      portfolio: profile.socialLinks?.portfolio || '',
      linkedin: profile.socialLinks?.linkedin || '',
      other: (profile.socialLinks?.other || []).map((link) => ({
        label: link.label,
        url: link.url,
      })),
    },
    teamMembers: clonePublicTeamMembers(profile.teamMembers),
    profileImage: null,
    published: profile.published,
    updatedAt: profile.updatedAt,
    updatedBy: profile.updatedBy,
  };
}

export interface DeveloperProfileValidationResult {
  valid: boolean;
  errors: string[];
  sanitized: DeveloperProfileData;
}

/**
 * Validates and normalizes an admin-edited developer profile before writing to Firestore.
 * Always clears dynamic portrait upload metadata because the Lead Developer portrait is fixed statically.
 * Team members are managed authoritatively via `developerTeamMembers` and projected via an explicit allowlist.
 */
export function validateAndSanitizeDeveloperProfile(
  input: Partial<DeveloperProfileData>,
  actorEmail: string
): DeveloperProfileValidationResult {
  const errors: string[] = [];

  const fullName = String(input.fullName ?? '').trim().slice(0, 120);
  if (!fullName) {
    errors.push('Full name is required.');
  }

  const professionalTitle = String(input.professionalTitle ?? '').trim().slice(0, 160);
  if (!professionalTitle) {
    errors.push('Professional title is required.');
  }

  const education = String(input.education ?? '').trim().slice(0, 160);
  if (!education) {
    errors.push('Education is required.');
  }

  const semester = String(input.semester ?? '').trim().slice(0, 80);
  const academicBackground = String(input.academicBackground ?? '').trim().slice(0, 160);

  const biography = String(input.biography ?? '').trim().slice(0, 1500);
  if (!biography) {
    errors.push('Short biography is required.');
  }

  const philosophy = String(input.philosophy ?? '').trim().slice(0, 400);
  const institution = String(input.institution ?? '').trim().slice(0, 160);
  const location = String(input.location ?? '').trim().slice(0, 120);
  const customQuote = String(input.customQuote ?? '').trim().slice(0, 400);

  const personalityTraits = sanitizeStringList(input.personalityTraits, 24, 120);
  const interests = sanitizeStringList(input.interests, 24, 140);
  const achievements = sanitizeStringList(input.achievements, 20, 200);

  const rawSocial = input.socialLinks || {};
  const checkSocial = (rawVal: string | undefined, label: string): string => {
    const trimmed = String(rawVal ?? '').trim();
    if (!trimmed) return '';
    if (!isSafeHttpUrl(trimmed)) {
      errors.push(`${label} link must be a valid https:// or http:// URL.`);
      return '';
    }
    return trimmed.slice(0, 300);
  };

  const github = checkSocial(rawSocial.github, 'GitHub');
  const portfolio = checkSocial(rawSocial.portfolio, 'Portfolio');
  const linkedin = checkSocial(rawSocial.linkedin, 'LinkedIn');

  const otherLinks: DeveloperCustomLink[] = [];
  if (Array.isArray(rawSocial.other)) {
    for (let i = 0; i < Math.min(rawSocial.other.length, 8); i += 1) {
      const entry = rawSocial.other[i];
      const lbl = String(entry?.label ?? '').trim().slice(0, 60);
      const url = String(entry?.url ?? '').trim();
      if (!lbl && !url) continue;
      if (!lbl) {
        errors.push(`Custom link #${i + 1} requires a label.`);
        continue;
      }
      if (!isSafeHttpUrl(url)) {
        errors.push(`Custom link "${lbl}" must be a valid https:// or http:// URL.`);
        continue;
      }
      otherLinks.push({ label: lbl, url: url.slice(0, 300) });
    }
  }

  const sanitizedTeamMembers = parsePublicTeamProjection(input.teamMembers);

  const sanitized: DeveloperProfileData = {
    fullName,
    professionalTitle,
    education,
    semester,
    academicBackground,
    biography,
    personalityTraits,
    interests,
    philosophy,
    institution,
    location,
    customQuote,
    achievements,
    socialLinks: {
      github,
      portfolio,
      linkedin,
      other: otherLinks,
    },
    teamMembers: sanitizedTeamMembers,
    profileImage: null,
    published: Boolean(input.published),
    updatedAt: new Date().toISOString(),
    updatedBy: String(actorEmail || '').trim(),
  };

  return {
    valid: errors.length === 0,
    errors,
    sanitized,
  };
}

/**
 * Parses a raw Firestore document payload into a safe DeveloperProfileData structure.
 * Ignores any legacy profileImage fields because the lead developer portrait is fixed statically.
 * Older documents without `teamMembers` safely resolve `teamMembers: []` without inventing data.
 */
export function parseDeveloperProfileDocument(
  raw: Record<string, unknown> | null | undefined
): DeveloperProfileData {
  if (!raw || typeof raw !== 'object') {
    return cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
  }

  const rawSocial = (raw.socialLinks as Record<string, unknown> | undefined) || {};
  const rawOther = Array.isArray(rawSocial.other) ? rawSocial.other : [];
  const other: DeveloperCustomLink[] = [];
  for (const item of rawOther.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 60) : '';
    const url = typeof obj.url === 'string' ? normalizeOptionalHttpUrl(obj.url) : '';
    if (label && url) {
      other.push({ label, url });
    }
  }

  const parsedTeamMembers = parsePublicTeamProjection(raw.teamMembers);

  return {
    fullName:
      typeof raw.fullName === 'string' && raw.fullName.trim()
        ? raw.fullName.trim()
        : INITIAL_DEVELOPER_PROFILE.fullName,
    professionalTitle:
      typeof raw.professionalTitle === 'string' && raw.professionalTitle.trim()
        ? raw.professionalTitle.trim()
        : INITIAL_DEVELOPER_PROFILE.professionalTitle,
    education:
      typeof raw.education === 'string' ? raw.education.trim() : INITIAL_DEVELOPER_PROFILE.education,
    semester:
      typeof raw.semester === 'string' ? raw.semester.trim() : INITIAL_DEVELOPER_PROFILE.semester,
    academicBackground:
      typeof raw.academicBackground === 'string'
        ? raw.academicBackground.trim()
        : INITIAL_DEVELOPER_PROFILE.academicBackground,
    biography:
      typeof raw.biography === 'string' ? raw.biography.trim() : INITIAL_DEVELOPER_PROFILE.biography,
    personalityTraits: Array.isArray(raw.personalityTraits)
      ? sanitizeStringList(raw.personalityTraits as string[], 24, 120)
      : [...INITIAL_DEVELOPER_PROFILE.personalityTraits],
    interests: Array.isArray(raw.interests)
      ? sanitizeStringList(raw.interests as string[], 24, 140)
      : [...INITIAL_DEVELOPER_PROFILE.interests],
    philosophy:
      typeof raw.philosophy === 'string' ? raw.philosophy.trim() : INITIAL_DEVELOPER_PROFILE.philosophy,
    institution: typeof raw.institution === 'string' ? raw.institution.trim() : '',
    location: typeof raw.location === 'string' ? raw.location.trim() : '',
    customQuote: typeof raw.customQuote === 'string' ? raw.customQuote.trim() : '',
    achievements: Array.isArray(raw.achievements)
      ? sanitizeStringList(raw.achievements as string[], 20, 200)
      : [],
    socialLinks: {
      github: typeof rawSocial.github === 'string' ? normalizeOptionalHttpUrl(rawSocial.github) : '',
      portfolio:
        typeof rawSocial.portfolio === 'string' ? normalizeOptionalHttpUrl(rawSocial.portfolio) : '',
      linkedin:
        typeof rawSocial.linkedin === 'string' ? normalizeOptionalHttpUrl(rawSocial.linkedin) : '',
      other,
    },
    teamMembers: parsedTeamMembers,
    profileImage: null,
    published: raw.published !== undefined ? Boolean(raw.published) : true,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
  };
}

/**
 * Compares mutable Lead Developer editor fields between draft and saved baseline to detect unsaved edits.
 */
export function hasDeveloperProfileChanges(
  draft: DeveloperProfileData,
  baseline: DeveloperProfileData
): boolean {
  const serialize = (p: DeveloperProfileData) =>
    JSON.stringify({
      fullName: p.fullName,
      professionalTitle: p.professionalTitle,
      education: p.education,
      semester: p.semester,
      academicBackground: p.academicBackground,
      biography: p.biography,
      personalityTraits: p.personalityTraits,
      interests: p.interests,
      philosophy: p.philosophy,
      institution: p.institution || '',
      location: p.location || '',
      customQuote: p.customQuote || '',
      achievements: p.achievements || [],
      socialLinks: {
        github: p.socialLinks?.github || '',
        portfolio: p.socialLinks?.portfolio || '',
        linkedin: p.socialLinks?.linkedin || '',
        other: p.socialLinks?.other || [],
      },
      published: p.published,
    });

  return serialize(draft) !== serialize(baseline);
}
