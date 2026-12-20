import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Award,
  BookOpen,
  Building2,
  Code2,
  ExternalLink,
  Github,
  Globe,
  GraduationCap,
  Layers,
  Linkedin,
  MapPin,
  Microscope,
  Music,
  Palette,
  PenTool,
  Quote,
  RefreshCw,
  ShieldOff,
  Sparkles,
  Users,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import {
  DEFAULT_DEVELOPER_PORTFOLIO_URL,
  DeveloperProfileData,
  PublicDeveloperTeamMember,
  STATIC_DEVELOPER_PORTRAIT_PATH,
  isApprovedPublicSocialUrl,
  isSafeHttpUrl,
  isSafeTeamImageUrl,
  parsePublicTeamProjection,
} from '../../lib/developerProfilePolicy';
import {
  DeveloperProfileFetchResult,
  fetchDeveloperProfile,
  readCachedPublicDeveloperProfile,
} from '../../lib/developerProfileService';
import { AwkumEmblem } from './AwkumLogo';

export interface DeveloperProfileViewProps {
  onBack?: () => void;
  backLabel?: string;
  /**
   * Optional override used by Master Admin Live Preview to render unsaved edits
   * through the exact same shared portfolio component.
   */
  overrideProfile?: DeveloperProfileData | null;
  previewMode?: boolean;
  className?: string;
}

function getInterestIcon(interest: string): React.ComponentType<{ className?: string }> {
  const lower = interest.toLowerCase();
  if (lower.includes('program') || lower.includes('software') || lower.includes('code') || lower.includes('dev')) {
    return Code2;
  }
  if (lower.includes('ui') || lower.includes('ux') || lower.includes('interface')) {
    return Layers;
  }
  if (lower.includes('visual') || lower.includes('creative') || lower.includes('color') || lower.includes('art')) {
    return Palette;
  }
  if (lower.includes('music') || lower.includes('audio') || lower.includes('sound')) {
    return Music;
  }
  if (lower.includes('sketch') || lower.includes('draw') || lower.includes('idea')) {
    return PenTool;
  }
  if (lower.includes('product') || lower.includes('build')) {
    return Sparkles;
  }
  return Sparkles;
}

function getInitials(name: string): string {
  const parts = (name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'HQ';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export const DeveloperProfileView: React.FC<DeveloperProfileViewProps> = ({
  onBack,
  backLabel = 'Back to Portal',
  overrideProfile = null,
  previewMode = false,
  className = '',
}) => {
  const prefersReducedMotion = useReducedMotion();
  const [fetchState, setFetchState] = useState<DeveloperProfileFetchResult | null>(() => {
    if (overrideProfile) return null;
    const cached = readCachedPublicDeveloperProfile();
    return cached
      ? {
          status: 'loaded',
          profile: cached,
          existsInFirestore: true,
          isFallback: false,
        }
      : null;
  });
  const [isLoading, setIsLoading] = useState<boolean>(
    () => !overrideProfile && !readCachedPublicDeveloperProfile()
  );
  const [imgLoadError, setImgLoadError] = useState<boolean>(false);
  const [failedTeamImages, setFailedTeamImages] = useState<Record<string, boolean>>({});
  const hasVisibleProfileRef = React.useRef<boolean>(Boolean(fetchState?.profile));
  hasVisibleProfileRef.current = Boolean(fetchState?.profile);

  const loadProfile = useCallback(
    async (forceRefresh = false) => {
      if (overrideProfile) return;
      if (!hasVisibleProfileRef.current) {
        setIsLoading(true);
      }
      const res = await fetchDeveloperProfile({
        mode: 'public',
        forceRefresh,
      });
      // Preserve previously cached visible profile when offline/error occurs
      if (res.status === 'error' && hasVisibleProfileRef.current) {
        setIsLoading(false);
        return;
      }
      setFetchState(res);
      setImgLoadError(false);
      setFailedTeamImages({});
      setIsLoading(false);
    },
    [overrideProfile]
  );

  useEffect(() => {
    if (overrideProfile) {
      setIsLoading(false);
      setImgLoadError(false);
      setFailedTeamImages({});
      return;
    }
    void loadProfile(false);
  }, [overrideProfile, loadProfile]);

  const activeProfile: DeveloperProfileData | null = overrideProfile
    ? overrideProfile
    : fetchState?.profile || null;

  if (isLoading) {
    return (
      <div className={`max-w-3xl mx-auto space-y-4 ${className}`} aria-busy="true">
        {onBack && (
          <div className="h-10 w-36 rounded-xl bg-[#EFE3D3]/80 animate-pulse" />
        )}
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center gap-5">
            <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-3xl bg-[#EFE3D3] animate-pulse shrink-0" />
            <div className="space-y-2.5 flex-1">
              <div className="h-3.5 w-32 rounded bg-[#EFE3D3] animate-pulse" />
              <div className="h-7 w-56 rounded bg-[#EFE3D3] animate-pulse" />
              <div className="h-4 w-72 max-w-full rounded bg-[#EFE3D3] animate-pulse" />
            </div>
          </div>
          <div className="space-y-2 pt-2">
            <div className="h-3.5 w-full rounded bg-[#EFE3D3]/80 animate-pulse" />
            <div className="h-3.5 w-11/12 rounded bg-[#EFE3D3]/80 animate-pulse" />
            <div className="h-3.5 w-4/5 rounded bg-[#EFE3D3]/80 animate-pulse" />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="h-24 rounded-2xl bg-[#FFF9F1] border border-[#E6D8C7] animate-pulse" />
          <div className="h-24 rounded-2xl bg-[#FFF9F1] border border-[#E6D8C7] animate-pulse" />
        </div>
      </div>
    );
  }

  if (!overrideProfile && fetchState?.status === 'unpublished') {
    return (
      <div className={`max-w-2xl mx-auto space-y-4 ${className}`}>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors cursor-pointer touch-manipulation"
          >
            <ArrowLeft className="w-4 h-4 text-[#493222]" />
            <span>{backLabel}</span>
          </button>
        )}
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-3 shadow-2xs">
          <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto">
            <ShieldOff className="w-6 h-6" />
          </div>
          <h2 className="font-serif font-bold text-lg text-[#38271C]">
            Developer Profile Unavailable
          </h2>
          <p className="text-xs text-[#806A56] max-w-sm mx-auto leading-relaxed">
            The developer profile is currently set to private draft mode by the administrator.
            Please check back later.
          </p>
        </div>
      </div>
    );
  }

  if (!overrideProfile && (fetchState?.status === 'error' || !activeProfile)) {
    return (
      <div className={`max-w-2xl mx-auto space-y-4 ${className}`}>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors cursor-pointer touch-manipulation"
          >
            <ArrowLeft className="w-4 h-4 text-[#493222]" />
            <span>{backLabel}</span>
          </button>
        )}
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-4 shadow-2xs">
          <div className="w-12 h-12 rounded-2xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center mx-auto">
            <Code2 className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="font-serif font-bold text-lg text-[#38271C]">
              Unable to Load Developer Profile
            </h2>
            <p className="text-xs text-[#806A56] max-w-sm mx-auto">
              {fetchState?.error || 'Please check your internet connection and try again.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadProfile(true)}
            className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry</span>
          </button>
        </div>
      </div>
    );
  }

  if (!activeProfile) {
    return null;
  }

  const staticPortraitUrl = !imgLoadError ? STATIC_DEVELOPER_PORTRAIT_PATH : null;

  const social = activeProfile.socialLinks || {};
  const validGithub = isSafeHttpUrl(social.github) ? social.github!.trim() : '';
  const validPortfolio = isSafeHttpUrl(social.portfolio)
    ? social.portfolio!.trim()
    : DEFAULT_DEVELOPER_PORTFOLIO_URL;
  const validLinkedin = isSafeHttpUrl(social.linkedin) ? social.linkedin!.trim() : '';
  const validOtherLinks = (social.other || []).filter((l) => l.label && isSafeHttpUrl(l.url));
  const hasSocialLinks = Boolean(
    validGithub || validPortfolio || validLinkedin || validOtherLinks.length > 0
  );

  const achievements = (activeProfile.achievements || []).filter((a) => a.trim().length > 0);
  const personalityTraits = (activeProfile.personalityTraits || []).filter(
    (t) => t.trim().length > 0
  );
  const interests = (activeProfile.interests || []).filter((i) => i.trim().length > 0);
  const hasInstitution = Boolean(activeProfile.institution?.trim());
  const hasLocation = Boolean(activeProfile.location?.trim());
  const hasCustomQuote = Boolean(activeProfile.customQuote?.trim());
  const teamMembers: PublicDeveloperTeamMember[] = parsePublicTeamProjection(
    activeProfile.teamMembers
  );

  const MotionWrapper = prefersReducedMotion ? 'div' : motion.div;
  const motionProps = prefersReducedMotion
    ? {}
    : {
        initial: { opacity: 0, y: 8 },
        animate: { opacity: 1, y: 0 },
        transition: { duration: 0.24, ease: [0.22, 1, 0.36, 1] as const },
      };

  return (
    <MotionWrapper
      {...(motionProps as Record<string, unknown>)}
      className={`max-w-3xl mx-auto space-y-5 ${className}`}
    >
      {/* Top Action Bar */}
      {(onBack || previewMode || !overrideProfile) && (
        <div className="flex items-center justify-between gap-3">
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors cursor-pointer touch-manipulation"
            >
              <ArrowLeft className="w-4 h-4 text-[#493222]" />
              <span>{backLabel}</span>
            </button>
          ) : (
            <div />
          )}

          {previewMode ? (
            <span className="px-3 py-1 rounded-lg bg-[#EFE3D3] border border-[#E6D8C7] text-[11px] font-bold text-[#493222]">
              Live Preview {activeProfile.published ? '· Published' : '· Draft Only'}
            </span>
          ) : (
            !overrideProfile && (
              <button
                type="button"
                onClick={() => void loadProfile(true)}
                aria-label="Refresh developer profile"
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors cursor-pointer touch-manipulation"
              >
                <RefreshCw className="w-3.5 h-3.5 text-[#493222]" />
                <span>Refresh</span>
              </button>
            )
          )}
        </div>
      )}

      {/* Hero Profile Card */}
      <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-7 shadow-2xs space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center gap-5">
          {/* Portrait Frame */}
          <div className="relative w-36 h-36 sm:w-44 sm:h-44 rounded-3xl overflow-hidden bg-[#EFE3D3] border border-[#D8C7B4] shrink-0 flex items-center justify-center shadow-xs">
            {staticPortraitUrl ? (
              <img
                src={staticPortraitUrl}
                alt={`${activeProfile.fullName} portrait`}
                className="w-full h-full object-cover object-top"
                loading="eager"
                decoding="async"
                onError={() => setImgLoadError(true)}
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#F8F0E5] to-[#E6D8C7]/70 text-[#493222] select-none">
                <AwkumEmblem size={32} className="opacity-90 mb-1" />
                <span className="font-serif font-bold text-xs tracking-widest text-[#38271C]">
                  {getInitials(activeProfile.fullName)}
                </span>
              </div>
            )}
          </div>

          {/* Identity & Academic Standing */}
          <div className="min-w-0 space-y-2 flex-1">
            <div className="text-[11px] font-bold uppercase tracking-[0.14em] text-[#668064]">
              About the Developer
            </div>

            <h1 className="font-serif font-bold text-2xl sm:text-3xl tracking-tight text-[#38271C] leading-tight">
              {activeProfile.fullName}
            </h1>

            <p className="text-sm sm:text-[15px] font-semibold text-[#493222] leading-snug">
              {activeProfile.professionalTitle}
            </p>

            {/* Academic & Context Badges */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {activeProfile.education && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#F8F0E5] border border-[#E6D8C7] text-[11px] font-semibold text-[#38271C]">
                  <GraduationCap className="w-3.5 h-3.5 text-[#493222] shrink-0" />
                  <span>{activeProfile.education}</span>
                </span>
              )}
              {activeProfile.semester && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#EAF2E9] border border-[#668064]/25 text-[11px] font-semibold text-[#4A6148]">
                  <BookOpen className="w-3.5 h-3.5 text-[#668064] shrink-0" />
                  <span>{activeProfile.semester}</span>
                </span>
              )}
              {activeProfile.academicBackground && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FFFDF9] border border-[#E6D8C7] text-[11px] font-medium text-[#806A56]">
                  <Microscope className="w-3.5 h-3.5 text-[#806A56] shrink-0" />
                  <span>Background: {activeProfile.academicBackground}</span>
                </span>
              )}
            </div>

            {(hasInstitution || hasLocation) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs text-[#806A56]">
                {hasInstitution && (
                  <span className="inline-flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-[#493222]/80 shrink-0" />
                    <span>{activeProfile.institution}</span>
                  </span>
                )}
                {hasLocation && (
                  <span className="inline-flex items-center gap-1.5">
                    <MapPin className="w-3.5 h-3.5 text-[#493222]/80 shrink-0" />
                    <span>{activeProfile.location}</span>
                  </span>
                )}
              </div>
            )}
            {validPortfolio && (
              <div className="pt-2">
                <a
                  href={validPortfolio}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold transition-colors shadow-xs touch-manipulation"
                >
                  <Globe className="w-4 h-4 shrink-0" />
                  <span>Visit Portfolio</span>
                  <ExternalLink className="w-3.5 h-3.5 opacity-80 shrink-0" />
                </a>
              </div>
            )}
          </div>
        </div>

        {/* Biography */}
        {activeProfile.biography && (
          <div className="pt-4 border-t border-[#E6D8C7]/80 space-y-2">
            <h2 className="text-[11px] font-bold uppercase tracking-wider text-[#806A56]">
              Biography
            </h2>
            <p className="text-sm sm:text-[15px] text-[#38271C]/90 leading-relaxed whitespace-pre-line">
              {activeProfile.biography}
            </p>
          </div>
        )}

        {/* Personal Philosophy */}
        {activeProfile.philosophy && (
          <blockquote className="rounded-2xl bg-[#F8F0E5] border border-[#E6D8C7] px-4 py-3.5 sm:px-5 sm:py-4 flex items-start gap-3">
            <Quote className="w-4 h-4 text-[#493222] shrink-0 mt-1" />
            <div className="space-y-1">
              <p className="font-serif text-sm sm:text-[15px] italic font-medium text-[#38271C] leading-relaxed">
                “{activeProfile.philosophy}”
              </p>
              <span className="block text-[10px] font-bold uppercase tracking-wider text-[#806A56]">
                Personal Philosophy
              </span>
            </div>
          </blockquote>
        )}

        {/* Optional Custom Quote */}
        {hasCustomQuote && (
          <blockquote className="rounded-2xl bg-[#FFFDF9] border border-[#E6D8C7] px-4 py-3 text-xs sm:text-sm text-[#493222] italic leading-relaxed">
            “{activeProfile.customQuote}”
          </blockquote>
        )}
      </section>

      {/* Always-visible Meet Our Team Section directly below Lead Developer card */}
      <section
        id="section-my-team"
        aria-label="Meet Our Team"
        className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-7 shadow-2xs space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2 pb-4 border-b border-[#E6D8C7]/80">
          <div className="space-y-1">
            <h2 className="font-serif font-bold text-xl sm:text-2xl text-[#38271C] tracking-tight">
              Meet Our Team
            </h2>
            <p className="text-xs sm:text-[13px] text-[#806A56]">
              The people behind AWKUM ClassHub
            </p>
          </div>
          {teamMembers.length > 0 && (
            <span className="text-xs font-semibold text-[#668064] tabular-nums">
              {teamMembers.length} {teamMembers.length === 1 ? 'Member' : 'Members'}
            </span>
          )}
        </div>

        {teamMembers.length === 0 ? (
          <div className="py-8 px-4 rounded-2xl bg-[#FFFDF9] border border-dashed border-[#E6D8C7] text-center space-y-2">
            <div className="w-11 h-11 rounded-2xl bg-[#F8F0E5] border border-[#E6D8C7] text-[#493222] flex items-center justify-center mx-auto">
              <Users className="w-5 h-5" />
            </div>
            <h3 className="font-serif font-bold text-base text-[#38271C]">
              No Team Members Published Yet
            </h3>
            <p className="text-xs text-[#806A56] max-w-sm mx-auto leading-relaxed">
              Published contributors will appear here once added by the administrator.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {teamMembers.map((member, index) => {
              const hasValidPhoto = Boolean(
                member.photoUrl && isSafeTeamImageUrl(member.photoUrl)
              );
              const safeImg =
                hasValidPhoto && !failedTeamImages[member.id] ? member.photoUrl : '';
              const safeLink =
                member.socialUrl && isApprovedPublicSocialUrl(member.socialUrl)
                  ? member.socialUrl
                  : '';
              const accessibleAlt =
                member.altText?.trim() || `${member.name} — ${member.role}`;

              return (
                <article
                  key={member.id || `${member.name}-${index}`}
                  className="rounded-3xl bg-[#FFFDF9] border border-[#E6D8C7] p-5 shadow-2xs transition-colors hover:border-[#CBB49B] flex flex-col justify-between gap-4"
                >
                  <div className="space-y-3.5">
                    <div className="flex items-center gap-4">
                      {/* Consistent Square Portrait Frame */}
                      <div className="relative w-24 h-24 sm:w-28 sm:h-28 rounded-3xl overflow-hidden bg-[#EFE3D3] border border-[#D8C7B4] shrink-0 flex items-center justify-center shadow-xs">
                        {safeImg ? (
                          <img
                            src={safeImg}
                            alt={accessibleAlt}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover object-top"
                            loading="lazy"
                            decoding="async"
                            onError={() =>
                              setFailedTeamImages((prev) => ({
                                ...prev,
                                [member.id]: true,
                              }))
                            }
                          />
                        ) : (
                          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#F8F0E5] to-[#E6D8C7]/70 text-[#493222] select-none">
                            <AwkumEmblem size={26} className="opacity-90 mb-1" />
                            <span className="font-serif font-bold text-[11px] tracking-widest text-[#38271C]">
                              {getInitials(member.name)}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <h3 className="font-serif font-bold text-lg sm:text-xl text-[#38271C] tracking-tight leading-snug break-words">
                          {member.name}
                        </h3>
                        <p className="text-xs sm:text-[13px] font-semibold text-[#493222] leading-snug break-words">
                          {member.role}
                        </p>
                      </div>
                    </div>

                    {member.bio && (
                      <p className="text-xs sm:text-[13px] text-[#38271C]/90 leading-relaxed pt-3 border-t border-[#E6D8C7]/80 whitespace-pre-line">
                        {member.bio}
                      </p>
                    )}
                  </div>

                  {safeLink && (
                    <div className="pt-2 border-t border-[#E6D8C7]/70 flex items-center justify-end">
                      <a
                        href={safeLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors whitespace-nowrap"
                      >
                        <span>Profile</span>
                        <ExternalLink className="w-3.5 h-3.5 text-[#493222]" />
                      </a>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Developer Mindset, Craft, Milestones & Links */}
      <div className="space-y-5">
          {/* Personality Characteristics */}
          {personalityTraits.length > 0 && (
            <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
                  Personality &amp; Mindset
                </h2>
                <span className="text-[11px] font-medium text-[#806A56] tabular-nums">
                  {personalityTraits.length} traits
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {personalityTraits.map((trait, idx) => (
                  <span
                    key={`${trait}-${idx}`}
                    className="inline-flex items-center px-3 py-1.5 rounded-xl bg-[#F8F0E5] border border-[#E6D8C7] text-xs font-medium text-[#38271C]"
                  >
                    {trait}
                  </span>
                ))}
              </div>
            </section>
          )}

          {/* Interests & Craft */}
          {interests.length > 0 && (
            <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
                  Interests &amp; Craft
                </h2>
                <span className="text-[11px] font-medium text-[#806A56] tabular-nums">
                  {interests.length} areas
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {interests.map((interest, idx) => {
                  const Icon = getInterestIcon(interest);
                  return (
                    <div
                      key={`${interest}-${idx}`}
                      className="flex items-center gap-3 p-3.5 rounded-2xl bg-[#FFFDF9] border border-[#E6D8C7] text-[#38271C]"
                    >
                      <div className="w-9 h-9 rounded-xl bg-[#EFE3D3]/80 text-[#493222] flex items-center justify-center shrink-0">
                        <Icon className="w-4 h-4" />
                      </div>
                      <span className="text-xs sm:text-[13px] font-semibold leading-snug">
                        {interest}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Optional Achievements */}
          {achievements.length > 0 && (
            <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-3">
              <h2 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
                Milestones &amp; Achievements
              </h2>
              <ul className="space-y-2">
                {achievements.map((item, idx) => (
                  <li
                    key={`${item}-${idx}`}
                    className="flex items-start gap-2.5 p-3 rounded-2xl bg-[#FFFDF9] border border-[#E6D8C7] text-xs sm:text-[13px] text-[#38271C] leading-relaxed"
                  >
                    <Award className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Optional Social & Portfolio Links */}
          {hasSocialLinks && (
            <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-3">
              <h2 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
                Connect &amp; Links
              </h2>
              <div className="flex flex-wrap gap-2.5">
                {validGithub && (
                  <a
                    href={validGithub}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#FFFDF9] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors"
                  >
                    <Github className="w-4 h-4 text-[#493222]" />
                    <span>GitHub</span>
                    <ExternalLink className="w-3 h-3 text-[#806A56]" />
                  </a>
                )}
                {validPortfolio && (
                  <a
                    href={validPortfolio}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#FFFDF9] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors"
                  >
                    <Globe className="w-4 h-4 text-[#493222]" />
                    <span>Portfolio</span>
                    <ExternalLink className="w-3 h-3 text-[#806A56]" />
                  </a>
                )}
                {validLinkedin && (
                  <a
                    href={validLinkedin}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#FFFDF9] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors"
                  >
                    <Linkedin className="w-4 h-4 text-[#493222]" />
                    <span>LinkedIn</span>
                    <ExternalLink className="w-3 h-3 text-[#806A56]" />
                  </a>
                )}
                {validOtherLinks.map((link, idx) => (
                  <a
                    key={`${link.label}-${idx}`}
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#FFFDF9] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-[#493222]" />
                    <span>{link.label}</span>
                  </a>
                ))}
              </div>
            </section>
          )}
      </div>
    </MotionWrapper>
  );
};
