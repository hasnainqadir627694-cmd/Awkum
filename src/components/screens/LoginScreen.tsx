import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import {
  User,
  Lock,
  Eye,
  EyeOff,
  ArrowRight,
  AlertCircle,
  Check,
  X,
  Mail,
  GraduationCap,
  Building,
  Layers,
  Loader2,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  Send,
  Clock,
  ShieldCheck,
  BookOpen,
  Phone,
} from 'lucide-react';
import { AwkumEmblem } from '../common/AwkumLogo';
import { EmailVerificationPendingScreen, PendingVerificationContext } from './EmailVerificationPendingScreen';
import { auth } from '../../lib/firebase';
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  signOut,
  updateProfile,
} from 'firebase/auth';
import { subscribeToBranding, getCachedBranding, saveCachedBranding, getPublishedBranding } from '../../lib/brandingService';
import {
  resolveUserRole,
  registerStudentAccount,
  recordUserLoginEvent,
  setAuthOnboardingInProgress,
} from '../../lib/authService';
import {
  fetchRegistrationClasses,
  fetchRegistrationSections,
  RegistrationClassOption,
  RegistrationSectionOption,
} from '../../lib/academicStructureService';
import {
  verifyTeacherInvitation,
  reserveTeacherInvitation,
  completeReservedTeacherRegistration,
  claimTeacherInvitation,
  normalizeWhatsAppNumber,
} from '../../lib/teacherInvitationService';
import { AdminUser, BrandingConfig, StudentGender, UserRole } from '../../data/adminData';
import { setSharedCacheUserScope } from '../../lib/firestoreSharedCache';

interface LoginScreenProps {
  onLoginSuccess: (
    user: AdminUser,
    role: UserRole,
    resolutionMeta?: { isRevokedTeacher?: boolean; revocationDetails?: any }
  ) => void;
  onRequireEmailVerification?: (email: string, context?: PendingVerificationContext) => void;
  onPreloadRole?: (role: UserRole, mode?: 'student' | 'cr') => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({
  onLoginSuccess,
  onRequireEmailVerification,
  onPreloadRole,
}) => {
  // Top Entry Mode: 'account' (Student/Admin/Teacher standard login) vs 'teacher_invitation' (Join as Subject Teacher)
  const [portalEntryMode, setPortalEntryMode] = useState<'account' | 'teacher_invitation'>('account');

  // Account mode: 'login' | 'register'
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [pendingVerificationEmail, setPendingVerificationEmail] = useState<string | null>(null);
  const prefersReducedMotion = useReducedMotion();

  const switchAuthMode = (nextMode: 'login' | 'register') => {
    setAuthMode(nextMode);
    setErrorMessage('');
    setSuccessMessage('');
  };

  // Login form state
  const [studentId, setStudentId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);

  // Register form state
  const [fullName, setFullName] = useState('');
  const [fatherName, setFatherName] = useState('');
  const [regGender, setRegGender] = useState<StudentGender | ''>('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [confirmRegPassword, setConfirmRegPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [showConfirmRegPassword, setShowConfirmRegPassword] = useState(false);
  const [registrationClasses, setRegistrationClasses] = useState<RegistrationClassOption[]>([]);
  const [isLoadingClasses, setIsLoadingClasses] = useState<boolean>(false);
  const [classLoadError, setClassLoadError] = useState<string>('');
  const [selectedClassId, setSelectedClassId] = useState<string>('');

  const [registrationSections, setRegistrationSections] = useState<RegistrationSectionOption[]>([]);
  const [isLoadingSections, setIsLoadingSections] = useState<boolean>(false);
  const [sectionLoadError, setSectionLoadError] = useState<string>('');
  const [selectedSectionId, setSelectedSectionId] = useState<string>('');
  const sectionRequestSeqRef = useRef<number>(0);

  // Teacher Invitation Claim State
  const [inviteCode, setInviteCode] = useState('');
  const [invitePassword, setInvitePassword] = useState('');
  const [showInvitePassword, setShowInvitePassword] = useState(false);
  const [teacherClaimStep, setTeacherClaimStep] = useState<'verify' | 'register' | 'verification_pending'>('verify');
  const [verifiedSubject, setVerifiedSubject] = useState<{
    id: string;
    invitationId?: string;
    name: string;
    code: string;
    creditHours: number;
    assignedClass?: string;
    className?: string;
    sectionName?: string;
    institutionName?: string;
    description?: string;
  } | null>(null);

  const [teacherFullName, setTeacherFullName] = useState('');
  const [teacherEmail, setTeacherEmail] = useState('');
  const [teacherWhatsApp, setTeacherWhatsApp] = useState('');
  const [teacherPassword, setTeacherPassword] = useState('');
  const [teacherConfirmPassword, setTeacherConfirmPassword] = useState('');
  const [showTeacherPassword, setShowTeacherPassword] = useState(false);
  const [teacherResendCooldown, setTeacherResendCooldown] = useState(60);
  const [isCheckingTeacherVerification, setIsCheckingTeacherVerification] = useState(false);

  // Shared status state
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [showForgotModal, setShowForgotModal] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotSent, setForgotSent] = useState(false);

  // Synchronous initialization from local storage cache prevents default branding flash on initial mount
  const [branding, setBranding] = useState<BrandingConfig>(() => getCachedBranding());

  // Subscribe to live branding updates and available classes in real time
  useEffect(() => {
    getPublishedBranding().then((cfg) => {
      if (cfg) {
        setBranding(cfg);
        saveCachedBranding(cfg);
      }
    });

    const unsubscribeBranding = subscribeToBranding((cfg) => {
      setBranding(cfg);
      saveCachedBranding(cfg);
    });

    return () => {
      unsubscribeBranding();
    };
  }, []);

  // Dynamically load Active + Registration-Open Academic Classes whenever Student Registration opens
  useEffect(() => {
    if (portalEntryMode !== 'account' || authMode !== 'register') return;
    let cancelled = false;
    setIsLoadingClasses(true);
    setClassLoadError('');

    fetchRegistrationClasses()
      .then((res) => {
        if (cancelled) return;
        if (!res.success) {
          setRegistrationClasses([]);
          setClassLoadError(res.error || 'Unable to load available academic classes.');
          return;
        }
        const classes = Array.isArray(res.classes) ? res.classes : [];
        setRegistrationClasses(classes);
        setSelectedClassId((prev) =>
          prev && classes.some((c) => c.id === prev) ? prev : ''
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setRegistrationClasses([]);
        setClassLoadError(err?.message || 'Unable to load available academic classes.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingClasses(false);
      });

    return () => {
      cancelled = true;
    };
  }, [portalEntryMode, authMode]);

  // Dependent dynamic section loader with stale-response sequence guard
  useEffect(() => {
    const reqSeq = ++sectionRequestSeqRef.current;
    setSelectedSectionId('');
    setRegistrationSections([]);
    setSectionLoadError('');

    if (!selectedClassId) {
      setIsLoadingSections(false);
      return;
    }

    setIsLoadingSections(true);
    fetchRegistrationSections(selectedClassId)
      .then((res) => {
        if (sectionRequestSeqRef.current !== reqSeq) return;
        if (!res.success) {
          setRegistrationSections([]);
          setSectionLoadError(res.error || 'Unable to load sections for the selected class.');
          return;
        }
        setRegistrationSections(Array.isArray(res.sections) ? res.sections : []);
      })
      .catch((err) => {
        if (sectionRequestSeqRef.current !== reqSeq) return;
        setRegistrationSections([]);
        setSectionLoadError(err?.message || 'Unable to load sections for the selected class.');
      })
      .finally(() => {
        if (sectionRequestSeqRef.current === reqSeq) {
          setIsLoadingSections(false);
        }
      });
  }, [selectedClassId]);

  // Cooldown timer for teacher verification email
  useEffect(() => {
    let timer: any;
    if (teacherClaimStep === 'verification_pending' && teacherResendCooldown > 0) {
      timer = setTimeout(() => setTeacherResendCooldown((prev) => prev - 1), 1000);
    }
    return () => clearTimeout(timer);
  }, [teacherClaimStep, teacherResendCooldown]);

  // Handler: Step 1 - Verify invitation code & password
  const handleVerifyInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');
    setSuccessMessage('');

    const cleanCode = inviteCode.trim().toUpperCase();
    const cleanPass = invitePassword.trim();

    if (!cleanCode) {
      setErrorMessage('Please enter the Subject Invitation Code.');
      return;
    }
    if (!cleanPass) {
      setErrorMessage('Please enter the Invitation Password.');
      return;
    }

    setIsLoading(true);

    try {
      const res = await verifyTeacherInvitation({
        invitationCode: cleanCode,
        invitationPassword: cleanPass,
      });

      setIsLoading(false);

      if (!res.success || !res.subject) {
        setErrorMessage(res.error || 'Invalid subject invitation credentials. Please check details.');
        return;
      }

      setVerifiedSubject({
        ...res.subject,
        invitationId: res.invitationId || res.preview?.invitationId,
        className: res.preview?.className,
        sectionName: res.preview?.sectionName,
        institutionName: res.preview?.institutionName,
      });
      setTeacherClaimStep('register');
      const scopeLabel = res.preview?.className && res.preview?.sectionName
        ? `${res.preview.className} · Section ${res.preview.sectionName}`
        : res.subject.assignedClass || '';
      setSuccessMessage(
        `Invitation verified! Registering as Subject Teacher for ${res.subject.code} — ${res.subject.name}${scopeLabel ? ` (${scopeLabel})` : ''}.`
      );
    } catch (err: any) {
      setIsLoading(false);
      setErrorMessage(err?.message || 'Error verifying invitation credentials.');
    }
  };

  // Handler: Step 2 - Register teacher account & send Firebase verification email
  const handleTeacherRegistrationSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');
    setSuccessMessage('');

    if (!teacherFullName.trim()) {
      setErrorMessage('Please enter your full name.');
      return;
    }
    if (!teacherEmail.trim()) {
      setErrorMessage('Please enter your university/official email.');
      return;
    }

    const phoneValidation = normalizeWhatsAppNumber(teacherWhatsApp);
    if (!phoneValidation.valid) {
      setErrorMessage(phoneValidation.error || 'Please enter a valid WhatsApp phone number.');
      return;
    }

    if (!teacherPassword || teacherPassword.length < 6) {
      setErrorMessage('Please choose a secure password (at least 6 characters).');
      return;
    }
    if (teacherPassword !== teacherConfirmPassword) {
      setErrorMessage('Passwords do not match. Please enter matching passwords.');
      return;
    }

    setIsLoading(true);
    setAuthOnboardingInProgress(true);
    const cleanEmail = teacherEmail.trim().toLowerCase();
    const cleanName = teacherFullName.trim();
    const cleanPhone = phoneValidation.normalized;
    let createdFreshAuthAccount = false;

    try {
      let authUser = auth?.currentUser;

      // 1. Create account or authenticate existing account
      if (auth) {
        try {
          const cred = await createUserWithEmailAndPassword(auth, cleanEmail, teacherPassword);
          authUser = cred.user;
          createdFreshAuthAccount = true;
        } catch (authErr: any) {
          if (authErr?.code === 'auth/email-already-in-use') {
            try {
              const cred = await signInWithEmailAndPassword(auth, cleanEmail, teacherPassword);
              authUser = cred.user;
            } catch {
              setIsLoading(false);
              setErrorMessage('An account with this email already exists. Please enter your existing account password to confirm ownership.');
              return;
            }
          } else {
            setIsLoading(false);
            setErrorMessage(authErr?.message || 'Failed to create teacher account in Firebase Authentication.');
            return;
          }
        }
      }

      if (!authUser) {
        setIsLoading(false);
        setErrorMessage('Firebase Authentication error. Please try again.');
        return;
      }

      // Update Firebase Auth displayName
      try {
        await updateProfile(authUser, { displayName: cleanName });
      } catch {
        // non-blocking displayName update
      }

      const effectiveUid = authUser.uid;
      const scopeLabel =
        verifiedSubject?.className && verifiedSubject?.sectionName
          ? `${verifiedSubject.className} · Section ${verifiedSubject.sectionName}`
          : verifiedSubject?.assignedClass || '';

      // 2. If email is already verified (e.g., an existing teacher registering a 2nd/3rd subject),
      //    claim atomically right away (supports both server API and static-hosting Firestore fallback).
      if (authUser.emailVerified) {
        const claimRes = await claimTeacherInvitation({
          invitationCode: inviteCode.trim().toUpperCase(),
          invitationPassword: invitePassword,
          teacherUid: effectiveUid,
          teacherEmail: cleanEmail,
          teacherName: cleanName,
          whatsappNumber: cleanPhone,
          subjectId: verifiedSubject?.id,
          subjectName: verifiedSubject?.name,
          subjectCode: verifiedSubject?.code,
          assignedClass: verifiedSubject?.assignedClass,
        });

        if (!claimRes.success) {
          setIsLoading(false);
          setErrorMessage(claimRes.error || 'Failed to activate teacher assignment.');
          return;
        }
      } else {
        // 3. Unverified account: atomically reserve the invitation & persist non-privileged
        //    teacher onboarding intent (prevents Student fallback during/after email verification).
        const reserveRes = await reserveTeacherInvitation({
          invitationId: verifiedSubject?.invitationId,
          invitationCode: inviteCode.trim().toUpperCase(),
          invitationPassword: invitePassword,
          teacherUid: effectiveUid,
          teacherEmail: cleanEmail,
          teacherName: cleanName,
          whatsappNumber: cleanPhone,
        });

        if (!reserveRes.success) {
          if (createdFreshAuthAccount && auth && !authUser.emailVerified) {
            await signOut(auth).catch(() => {});
          }
          setIsLoading(false);
          setErrorMessage(reserveRes.error || 'Failed to reserve subject invitation.');
          return;
        }

        try {
          await sendEmailVerification(authUser);
        } catch (emailErr: any) {
          console.warn('[Firebase Auth] Verification email notice:', emailErr);
        }

        setIsLoading(false);
        setTeacherResendCooldown(60);

        if (onRequireEmailVerification) {
          onRequireEmailVerification(cleanEmail, {
            intent: 'teacher',
            subjectName: verifiedSubject?.name,
            subjectCode: verifiedSubject?.code,
            classSectionLabel: scopeLabel,
          });
        } else {
          setTeacherClaimStep('verification_pending');
          setSuccessMessage(
            `Invitation reserved for ${cleanName}. Please verify ${cleanEmail} using the link sent to your inbox.`
          );
        }
        return;
      }

      setIsLoading(false);
      setSuccessMessage(
        `Welcome, ${cleanName}! You are registered as the managing teacher for ${verifiedSubject?.code || ''} ${verifiedSubject?.name || 'your subject'}. Opening your Teacher Workspace...`
      );

      const resolution = await resolveUserRole(cleanEmail, teacherPassword, effectiveUid, { checkTeacherInvite: true });
      if (resolution.isRevokedTeacher || resolution.user?.teacherStatus === 'revoked') {
        const revokedUser: AdminUser = {
          ...(resolution.user || {
            id: effectiveUid,
            uid: effectiveUid,
            name: cleanName,
            email: cleanEmail,
            status: 'active',
            registeredDate: new Date().toISOString(),
            department: 'Department of Computer Science & Software Engineering',
          }),
          role: 'teacher',
          roles: ['teacher'],
          isCR: false,
          crStatus: 'none',
          teacherStatus: 'revoked',
        };
        onLoginSuccess(revokedUser, 'teacher', {
          isRevokedTeacher: true,
          revocationDetails: resolution.revocationDetails,
        });
        return;
      }

      const activeTeacherUser: AdminUser = resolution.user
        ? {
            ...resolution.user,
            name: cleanName,
            role: 'teacher',
            roles: ['teacher'],
            teacherStatus: 'active',
            subjectAccessStatus: 'active',
          }
        : {
            id: effectiveUid,
            uid: effectiveUid,
            name: cleanName,
            email: cleanEmail,
            role: 'teacher',
            roles: ['teacher'],
            teacherStatus: 'active',
            subjectAccessStatus: 'active',
            status: 'active',
            assignedClass: verifiedSubject?.assignedClass || '',
            assignedSubjects: verifiedSubject ? [verifiedSubject.id].filter(Boolean) : [],
            registeredDate: new Date().toISOString(),
            emailVerified: true,
          };

      if (rememberMe && typeof window !== 'undefined') {
        try {
          localStorage.setItem(
            'awkum_active_session',
            JSON.stringify({
              email: cleanEmail,
              uid: effectiveUid,
              role: 'teacher',
              savedAt: Date.now(),
            })
          );
        } catch {}
      }

      recordUserLoginEvent(activeTeacherUser, 'teacher_invite').catch(() => {});
      onLoginSuccess(activeTeacherUser, 'teacher');
      return;
    } catch (err: any) {
      setIsLoading(false);
      setErrorMessage(err?.message || 'Error completing teacher registration.');
    } finally {
      setAuthOnboardingInProgress(false);
    }
  };

  // Handler: Step 3 - Check if email is verified and complete reserved teacher registration
  const handleCheckTeacherVerification = async () => {
    setIsCheckingTeacherVerification(true);
    setErrorMessage('');

    try {
      if (!auth?.currentUser) {
        setIsCheckingTeacherVerification(false);
        setErrorMessage('Authentication session expired. Please sign in again.');
        return;
      }

      await auth.currentUser.reload();
      if (!auth.currentUser.emailVerified) {
        setIsCheckingTeacherVerification(false);
        setErrorMessage(
          'Email verification is not detected yet. Please open the link in your inbox (or Spam folder) and try again.'
        );
        return;
      }

      const cleanEmail = (auth.currentUser.email || teacherEmail).trim().toLowerCase();
      const cleanName = teacherFullName.trim() || auth.currentUser.displayName || 'Faculty Member';

      const completeRes = await completeReservedTeacherRegistration(verifiedSubject?.invitationId);

      setIsCheckingTeacherVerification(false);

      if (!completeRes.success) {
        setErrorMessage(completeRes.error || 'Failed to finalize teacher invitation assignment.');
        return;
      }

      setSuccessMessage(`Welcome, ${cleanName}! Opening your Teacher Workspace...`);

      const resolution = await resolveUserRole(cleanEmail, teacherPassword, auth.currentUser.uid, { checkTeacherInvite: true });
      if (resolution.isRevokedTeacher || resolution.user?.teacherStatus === 'revoked') {
        const revokedUser: AdminUser = {
          ...(resolution.user || {
            id: auth.currentUser.uid,
            uid: auth.currentUser.uid,
            name: cleanName,
            email: cleanEmail,
            status: 'active',
            registeredDate: new Date().toISOString(),
            department: 'Department of Computer Science & Software Engineering',
          }),
          role: 'teacher',
          roles: ['teacher'],
          isCR: false,
          crStatus: 'none',
          teacherStatus: 'revoked',
        };
        onLoginSuccess(revokedUser, 'teacher', {
          isRevokedTeacher: true,
          revocationDetails: resolution.revocationDetails,
        });
        return;
      }

      if (!resolution.success || !resolution.user) {
        setErrorMessage(resolution.error || 'Unable to load Teacher Workspace. Please try signing in again.');
        return;
      }

      const teacherUser: AdminUser = {
        ...resolution.user,
        name: cleanName,
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
      };

      if (rememberMe && typeof window !== 'undefined') {
        try {
          localStorage.setItem(
            'awkum_active_session',
            JSON.stringify({
              email: cleanEmail,
              uid: auth.currentUser.uid,
              role: 'teacher',
              savedAt: Date.now(),
            })
          );
        } catch {}
      }

      recordUserLoginEvent(teacherUser, 'teacher_invite').catch(() => {});
      onLoginSuccess(teacherUser, 'teacher');
    } catch (err: any) {
      setIsCheckingTeacherVerification(false);
      setErrorMessage(err?.message || 'Error checking verification status.');
    }
  };

  // Handler: Resend verification email for teacher
  const handleResendTeacherVerificationEmail = async () => {
    if (teacherResendCooldown > 0) return;
    setIsLoading(true);
    try {
      if (auth?.currentUser) {
        await sendEmailVerification(auth.currentUser);
        setTeacherResendCooldown(60);
        setSuccessMessage(`New verification link dispatched to ${teacherEmail}. Please check your inbox.`);
        setTimeout(() => setSuccessMessage(''), 4000);
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to resend email at this time.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');
    setSuccessMessage('');

    if (!studentId.trim()) {
      setErrorMessage('Please enter your Student ID, university email, or Subject Invitation Code.');
      return;
    }

    if (!password) {
      setErrorMessage('Please enter your password or invitation password.');
      return;
    }

    setIsLoading(true);

    const cleanIdentifier = studentId.trim();
    const cleanPassword = password.trim();
    const isEmailIdentifier = cleanIdentifier.includes('@');

    // 0. Check if input is a teacher invitation code ONLY when identifier is not an email address
    if (!isEmailIdentifier && (cleanIdentifier.includes('-') || cleanIdentifier.length >= 6)) {
      try {
        const inviteRes = await verifyTeacherInvitation({
          invitationCode: cleanIdentifier.toUpperCase(),
          invitationPassword: cleanPassword,
        });

        if (inviteRes.success && inviteRes.subject) {
          setIsLoading(false);
          setPortalEntryMode('teacher_invitation');
          setInviteCode(cleanIdentifier.toUpperCase());
          setInvitePassword(cleanPassword);
          setVerifiedSubject({
            ...inviteRes.subject,
            invitationId: inviteRes.invitationId || inviteRes.preview?.invitationId,
            className: inviteRes.preview?.className,
            sectionName: inviteRes.preview?.sectionName,
            institutionName: inviteRes.preview?.institutionName,
          });
          setTeacherClaimStep('register');
          const scopeLabel = inviteRes.preview?.className && inviteRes.preview?.sectionName
            ? `${inviteRes.preview.className} · Section ${inviteRes.preview.sectionName}`
            : inviteRes.subject.assignedClass || '';
          setSuccessMessage(
            `Invitation verified! Registering as Subject Teacher for ${inviteRes.subject.code} — ${inviteRes.subject.name}${scopeLabel ? ` (${scopeLabel})` : ''}.`
          );
          return;
        }

        const lifecycleCodes = new Set([
          'LEGACY_INVITATION_REGENERATE_REQUIRED',
          'INVITATION_REVOKED',
          'INVITATION_EXPIRED',
          'INVITATION_EXHAUSTED',
          'INVITATION_RESERVED',
          'INVITATION_EMAIL_MISMATCH',
          'RATE_LIMITED',
        ]);
        if (inviteRes.code && lifecycleCodes.has(inviteRes.code)) {
          setIsLoading(false);
          setErrorMessage(
            inviteRes.error || 'This invitation cannot be redeemed. Please contact the Master Administrator.'
          );
          return;
        }
      } catch (e) {
        // Not a teacher invitation, proceed to standard account login below
      }
    }

    const isMasterAdmin = cleanIdentifier.toLowerCase() === 'hasnainbuilds724656@gmail.com';
    if (isMasterAdmin) {
      onPreloadRole?.('master_admin', 'student');
    }
    let authVerifiedUid: string | undefined = undefined;

    // 1. Authenticate email accounts strictly through Firebase Authentication (fail-closed)
    if (isEmailIdentifier) {
      if (!auth) {
        setIsLoading(false);
        setErrorMessage('Authentication service is currently unavailable. Please reload and try again.');
        return;
      }

      try {
        const cred = await signInWithEmailAndPassword(auth, cleanIdentifier, password);
        if (cred?.user?.uid) {
          authVerifiedUid = cred.user.uid;
          setSharedCacheUserScope(cred.user.uid);
        }
      } catch (authErr: any) {
        const code = authErr?.code || '';
        console.info('[Firebase Auth] Sign-in notice:', code);

        if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
          setIsLoading(false);
          setErrorMessage(
            isMasterAdmin
              ? 'Invalid credentials for Master Admin. Please check your password or use Forgot Password.'
              : 'Incorrect password. Please verify your credentials and try again.'
          );
          return;
        } else if (code === 'auth/user-not-found') {
          setIsLoading(false);
          setErrorMessage(
            isMasterAdmin
              ? 'Master Admin account not found in Firebase Authentication.'
              : 'No account found with this email in Firebase Authentication. Please click "Register here" below.'
          );
          return;
        } else if (code === 'auth/too-many-requests') {
          setIsLoading(false);
          setErrorMessage('Access temporarily disabled due to multiple failed login attempts. Please try again later or reset your password.');
          return;
        } else if (code === 'auth/user-disabled') {
          setIsLoading(false);
          setErrorMessage('This user account has been disabled in Firebase Authentication. Please contact IT Center.');
          return;
        } else {
          setIsLoading(false);
          setErrorMessage('Unable to verify your credentials right now. Please check your connection and try again.');
          return;
        }
      }

      if (!authVerifiedUid) {
        setIsLoading(false);
        setErrorMessage('Sign-in could not be verified. Please try again.');
        return;
      }
    }

    try {
      // Resolve role securely via authorization service with verified Firebase Auth UID
      const verifiedUid = authVerifiedUid || auth?.currentUser?.uid;
      const resolution = await resolveUserRole(cleanIdentifier, password, verifiedUid);

      if (resolution.requiresVerification) {
        setIsLoading(false);
        setPendingVerificationEmail(resolution.unverifiedEmail || cleanIdentifier);
        return;
      }

      if (!resolution.success) {
        setIsLoading(false);
        setErrorMessage(
          resolution.error ||
            'Account not registered. Please register below if you are a new student.'
        );
        return;
      }

      if (resolution.user && resolution.role) {
        onPreloadRole?.(resolution.role, 'student');

        // Save session if rememberMe is enabled
        if (rememberMe && typeof window !== 'undefined') {
          try {
            localStorage.setItem(
              'awkum_active_session',
              JSON.stringify({
                email: resolution.user.email,
                uid: resolution.user.uid,
                role: resolution.role,
                savedAt: Date.now(),
              })
            );
          } catch (e) {}
        }

        recordUserLoginEvent(resolution.user, 'email').catch(() => {});
        setIsLoading(false);
        onLoginSuccess(resolution.user, resolution.role, {
          isRevokedTeacher: resolution.isRevokedTeacher,
          revocationDetails: resolution.revocationDetails,
        });
      } else {
        setIsLoading(false);
        setErrorMessage('Unable to determine authorized portal role.');
      }
    } catch (err: any) {
      setIsLoading(false);
      setErrorMessage(err?.message || 'Authentication error. Please try again.');
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');
    setSuccessMessage('');

    if (!fullName.trim()) {
      setErrorMessage('Please enter your full name.');
      return;
    }

    if (!fatherName.trim()) {
      setErrorMessage("Please enter your father's name.");
      return;
    }

    if (regGender !== 'male' && regGender !== 'female') {
      setErrorMessage('Please select your gender (Male or Female).');
      return;
    }

    if (!regEmail.trim()) {
      setErrorMessage('Please enter your email address.');
      return;
    }

    if (!regPassword || regPassword.length < 6) {
      setErrorMessage('Please enter a secure password (at least 6 characters).');
      return;
    }

    if (!confirmRegPassword) {
      setErrorMessage('Please confirm your password.');
      return;
    }

    if (regPassword !== confirmRegPassword) {
      setErrorMessage('Passwords do not match. Please enter the same password in both fields.');
      return;
    }

    const chosenClass = registrationClasses.find((c) => c.id === selectedClassId);
    const chosenSection = registrationSections.find((s) => s.id === selectedSectionId);

    if (registrationClasses.length === 0) {
      setErrorMessage('No academic classes are currently open for registration. Please contact the institution.');
      return;
    }

    if (!chosenClass) {
      setErrorMessage('Please select your academic class.');
      return;
    }

    if (isLoadingSections) {
      setErrorMessage('Please wait while available sections load for your selected class.');
      return;
    }

    if (registrationSections.length === 0) {
      setErrorMessage('No sections are currently available for this class. Please contact the institution.');
      return;
    }

    if (!chosenSection || chosenSection.classId !== chosenClass.id) {
      setErrorMessage('Please select a valid section belonging to your chosen class.');
      return;
    }

    setIsLoading(true);

    try {
      const sectionDisplayLabel = chosenSection.label || `${chosenClass.name} ${chosenSection.name}`;
      const result = await registerStudentAccount({
        fullName,
        fatherName,
        gender: regGender,
        email: regEmail,
        password: regPassword,
        department: chosenClass.fullName || chosenClass.name,
        assignedClass: sectionDisplayLabel,
        classId: chosenClass.id,
        className: chosenClass.name,
        sectionId: chosenSection.id,
        sectionName: chosenSection.name,
        academicSession: chosenSection.academicSession || chosenClass.academicSession || '',
      });

      if (!result.success) {
        setIsLoading(false);
        setErrorMessage(result.error || 'Registration failed. Please check details.');
        return;
      }

      if (result.requiresVerification) {
        setIsLoading(false);
        setPendingVerificationEmail(result.unverifiedEmail || regEmail);
        return;
      }

      setIsLoading(false);
      setSuccessMessage(
        `Registration successful! Enrolled in ${chosenClass.name} — Section ${chosenSection.name}. Student ID: ${result.user?.studentId}`
      );

      // Smooth direct sign-in into student portal
      setTimeout(() => {
        if (result.user && result.role) {
          onLoginSuccess(result.user, result.role);
        }
      }, 1000);
    } catch (err: any) {
      setIsLoading(false);
      setErrorMessage(err?.message || 'An error occurred during registration.');
    }
  };

  if (pendingVerificationEmail) {
    return (
      <EmailVerificationPendingScreen
        email={pendingVerificationEmail}
        onVerified={() => {
          setPendingVerificationEmail(null);
          setSuccessMessage('Email verified successfully! You may now sign in to your student portal.');
          setAuthMode('login');
        }}
        onBackToLogin={() => {
          setPendingVerificationEmail(null);
          setErrorMessage('');
        }}
      />
    );
  }

  return (
    <div
      className="min-h-screen bg-[#FBF6EE] text-[#332014] flex flex-col justify-between selection:bg-[#462D1D] selection:text-[#FFF9F2] relative overflow-x-hidden"
      style={
        branding.bgImageEnabled && branding.bgImageUrl
          ? {
              backgroundImage: `url(${branding.bgImageUrl})`,
              backgroundSize: `${branding.bgImageScale || 100}%`,
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
            }
          : undefined
      }
    >
      {/* Optional Background Tint when custom bg image is enabled */}
      {branding.bgImageEnabled && branding.bgImageUrl && (
        <div className="absolute inset-0 bg-[#FBF6EE]/75 pointer-events-none z-0" />
      )}

      {/* UPPER CONTENT: BRANDING HEADER + FORM */}
      <div className="w-full max-w-[430px] mx-auto px-4 pt-10 sm:pt-12 pb-4 flex-1 flex flex-col items-center z-20">
        
        {/* BRANDING HEADER (Exact match to reference mockup) */}
        <div className="flex flex-col items-center text-center">
          {/* AWKUM Official Crest */}
          <div className="mb-2.5 flex items-center justify-center">
            <AwkumEmblem size={86} overrideLogoUrl={branding.logoUrl} className="drop-shadow-xs" />
          </div>

          {/* "AWKUM" Serif Heading */}
          <h1
            className="text-[32px] sm:text-[36px] font-extrabold tracking-[0.16em] text-[#332014] uppercase leading-none"
            style={{ fontFamily: "var(--font-serif, 'Cinzel', serif)" }}
          >
            AWKUM
          </h1>

          {/* "Abdul Wali Khan University Mardan" Subtitle */}
          <p
            className="text-[13px] sm:text-[14px] font-medium text-[#58412F] tracking-wide mt-1 leading-tight"
            style={{ fontFamily: "var(--font-serif, 'Cinzel', serif)" }}
          >
            Abdul Wali Khan University Mardan
          </p>

          {/* Graduation Cap Center Glyph with Dual Flanking Hairlines */}
          <div className="flex items-center justify-center gap-3 my-2 w-full max-w-[210px]">
            <div className="flex-1 h-[1px] bg-[#D4C0AD]" />
            <GraduationCap className="w-4 h-4 text-[#614532]" strokeWidth={2.2} />
            <div className="flex-1 h-[1px] bg-[#D4C0AD]" />
          </div>

          {/* "ClassHub" Bold Title */}
          <h2 className="text-[36px] sm:text-[40px] font-bold text-[#24150E] tracking-tight leading-none">
            ClassHub
          </h2>

          {/* "UNIVERSAL PORTAL" Tag Badge */}
          <div className="mt-2.5">
            <span className="inline-flex items-center justify-center px-4 py-1 rounded-full bg-[#E3D1BE] text-[#4A301D] text-[10px] sm:text-[11px] font-bold tracking-[0.24em] uppercase shadow-2xs">
              UNIVERSAL PORTAL
            </span>
          </div>

          {/* Tagline */}
          <p className="text-[13px] sm:text-[14px] font-medium text-[#6B5544] mt-2">
            One Platform for a Better Academic Experience
          </p>
        </div>

        {/* Error and Success Alerts */}
        {errorMessage && (
          <div className="w-full mt-4 p-3.5 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl flex items-start gap-2.5 text-xs text-[#C84B31] shadow-2xs animate-in fade-in">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="flex-1">
              <span>{errorMessage}</span>
              {authMode === 'login' && errorMessage.includes('not registered') && (
                <button
                  type="button"
                  onClick={() => switchAuthMode('register')}
                  className="block mt-1 font-bold underline hover:opacity-90 cursor-pointer"
                >
                  Click here to register your account →
                </button>
              )}
            </div>
          </div>
        )}

        {successMessage && (
          <div className="w-full mt-4 p-3.5 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl flex items-start gap-2.5 text-xs text-[#557353] font-semibold animate-in fade-in shadow-2xs">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{successMessage}</span>
          </div>
        )}

        {/* Standard Login/Register vs Teacher Claim Flow */}
        {teacherClaimStep === 'verify' ? (
          <div className="w-full overflow-x-clip px-1 -mx-1">
            <AnimatePresence mode="wait" initial={false} custom={authMode === 'register' ? 1 : -1}>
              {authMode === 'login' ? (
                <motion.form
                  key="auth-login-form"
                  custom={-1}
                  initial={
                    prefersReducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, x: -16, y: 4, scale: 0.99 }
                  }
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={
                    prefersReducedMotion
                      ? { opacity: 0, transition: { duration: 0.06 } }
                      : {
                          opacity: 0,
                          x: -14,
                          y: -4,
                          scale: 0.99,
                          transition: { duration: 0.15, ease: [0.4, 0, 1, 1] },
                        }
                  }
                  transition={{
                    duration: prefersReducedMotion ? 0.08 : 0.22,
                    ease: [0.16, 1, 0.3, 1],
                  }}
                  onSubmit={handleLoginSubmit}
                  className="w-full space-y-3.5 mt-5 will-change-transform"
                >
              {/* Field 1: University Email */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-12 h-12 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <Mail className="w-5 h-5 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                  <label htmlFor="login-email" className="block text-[12px] sm:text-[13px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    University Email
                  </label>
                  <input
                    id="login-email"
                    type="text"
                    value={studentId}
                    onChange={(e) => setStudentId(e.target.value)}
                    placeholder="student@gmail.com"
                    className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal leading-normal"
                    autoComplete="email"
                  />
                </div>
              </div>

              {/* Field 2: Password */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-12 h-12 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <Lock className="w-5 h-5 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0">
                  <label htmlFor="login-password" className="block text-[12px] sm:text-[13px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    Password
                  </label>
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal leading-normal"
                    autoComplete="current-password"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="p-2 text-[#8C7665] hover:text-[#3D291D] transition-colors cursor-pointer shrink-0"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="w-5 h-5 stroke-[1.8]" /> : <Eye className="w-5 h-5 stroke-[1.8]" />}
                </button>
              </div>

              {/* Row: Remember Me & Forgot Password */}
              <div className="flex items-center justify-between pt-1 px-1">
                <label className="flex items-center gap-2.5 cursor-pointer select-none">
                  <div
                    onClick={() => setRememberMe(!rememberMe)}
                    className={`w-5 h-5 rounded-md flex items-center justify-center transition-colors cursor-pointer ${
                      rememberMe ? 'bg-[#462D1D] text-white' : 'bg-white border border-[#D5C2AF]'
                    }`}
                  >
                    {rememberMe && <Check className="w-3.5 h-3.5 stroke-[3]" />}
                  </div>
                  <span className="text-[13px] font-medium text-[#2E1D13]">Remember me</span>
                </label>

                <button
                  type="button"
                  onClick={() => setShowForgotModal(true)}
                  className="text-[13px] font-semibold text-[#2E1D13] hover:underline cursor-pointer"
                >
                  Forgot Password?
                </button>
              </div>

              {/* Primary Login Button */}
              <button
                type="submit"
                disabled={isLoading}
                className="w-full py-3.5 sm:py-4 mt-2 rounded-full bg-[#462D1D] hover:bg-[#341F12] active:bg-[#28160B] text-white font-bold text-[16px] shadow-[0_8px_22px_rgba(70,45,29,0.32)] hover:shadow-[0_10px_26px_rgba(70,45,29,0.4)] flex items-center justify-center gap-2.5 transition-all cursor-pointer disabled:opacity-60"
              >
                {isLoading ? (
                  <span className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>
                    <span>Login</span>
                    <ArrowRight className="w-5 h-5 stroke-[2.5]" />
                  </>
                )}
              </button>

              {/* Bottom Register Prompt */}
              <div className="pt-3 text-center">
                <p className="text-[13px] text-[#695444]">
                  New student and don&apos;t have an account?
                </p>
                <button
                  type="button"
                  onClick={() => switchAuthMode('register')}
                  className="mt-1 font-bold text-[14px] text-[#2E1D13] hover:underline inline-flex items-center gap-1 cursor-pointer"
                >
                  <span>Register here</span>
                  <ArrowRight className="w-4 h-4 inline stroke-[2.2]" />
                </button>
              </div>
            </motion.form>
          ) : (
            /* Student Registration Form */
            <motion.form
              key="auth-register-form"
              custom={1}
              initial={
                prefersReducedMotion
                  ? { opacity: 0 }
                  : { opacity: 0, x: 16, y: 4, scale: 0.99 }
              }
              animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
              exit={
                prefersReducedMotion
                  ? { opacity: 0, transition: { duration: 0.06 } }
                  : {
                      opacity: 0,
                      x: 14,
                      y: -4,
                      scale: 0.99,
                      transition: { duration: 0.15, ease: [0.4, 0, 1, 1] },
                    }
              }
              transition={{
                duration: prefersReducedMotion ? 0.08 : 0.22,
                ease: [0.16, 1, 0.3, 1],
              }}
              onSubmit={handleRegisterSubmit}
              className="w-full space-y-3 mt-5 will-change-transform"
            >
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl flex items-center gap-2.5 text-xs text-[#3D5C3B]">
                <GraduationCap className="w-4 h-4 text-[#557353] shrink-0" />
                <div>
                  <span className="font-bold block">Student Class &amp; Section Enrollment</span>
                  <span className="text-[11px] text-[#557353]">
                    Select your active academic class and section configured by the institution.
                  </span>
                </div>
              </div>

              {/* Full Name */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <User className="w-4 h-4 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                  <label htmlFor="reg-full-name" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    Full Name
                  </label>
                  <input
                    id="reg-full-name"
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Full Name"
                    autoComplete="off"
                    className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                  />
                </div>
              </div>

              {/* Father Name */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <User className="w-4 h-4 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                  <label htmlFor="reg-father-name" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    Father&apos;s Name
                  </label>
                  <input
                    id="reg-father-name"
                    type="text"
                    required
                    value={fatherName}
                    onChange={(e) => setFatherName(e.target.value)}
                    placeholder="Father Name"
                    autoComplete="off"
                    className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                  />
                </div>
              </div>

              {/* Gender (Mandatory — Male or Female) */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <User className="w-4 h-4 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                  <label htmlFor="reg-gender-select" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    Gender
                  </label>
                  <select
                    id="reg-gender-select"
                    value={regGender}
                    onChange={(e) => setRegGender(e.target.value as StudentGender | '')}
                    required
                    className="w-full text-[13px] text-[#24150E] bg-transparent outline-none font-medium cursor-pointer"
                  >
                    <option value="">Select Gender</option>
                    <option value="male">Male</option>
                    <option value="female">Female</option>
                  </select>
                </div>
              </div>

              {/* Email */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <Mail className="w-4 h-4 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                  <label htmlFor="reg-email" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    Email Address
                  </label>
                  <input
                    id="reg-email"
                    type="email"
                    required
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder="student@gmail.com"
                    autoComplete="off"
                    className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                  />
                </div>
              </div>

              {/* Step 1: Dynamic Academic Class Selection */}
              <div className="space-y-1.5">
                <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                  <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                    {isLoadingClasses ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Building className="w-4 h-4 stroke-[1.8]" />
                    )}
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                    <label htmlFor="reg-class-select" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                      Select Your Class
                    </label>
                    <select
                      id="reg-class-select"
                      value={selectedClassId}
                      onChange={(e) => setSelectedClassId(e.target.value)}
                      disabled={isLoadingClasses || registrationClasses.length === 0}
                      required
                      className="w-full text-[13px] text-[#24150E] bg-transparent outline-none font-medium cursor-pointer disabled:opacity-60"
                    >
                      <option value="">
                        {isLoadingClasses
                          ? 'Loading available classes...'
                          : registrationClasses.length === 0
                          ? 'No classes currently open'
                          : 'Choose your academic class...'}
                      </option>
                      {registrationClasses.map((cls) => (
                        <option key={cls.id} value={cls.id}>
                          {cls.name}
                          {cls.academicSession ? ` (${cls.academicSession})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {!isLoadingClasses && (classLoadError || registrationClasses.length === 0) && (
                  <p className="px-2 text-[11px] font-medium text-[#C84B31] flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {classLoadError ||
                        'No academic classes are currently open for registration. Please contact the institution.'}
                    </span>
                  </p>
                )}
              </div>

              {/* Step 2: Dependent Section Selection (appears dynamically after Class selection) */}
              {selectedClassId && (
                <div className="space-y-1.5">
                  <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                    <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                      {isLoadingSections ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Layers className="w-4 h-4 stroke-[1.8]" />
                      )}
                    </div>
                    <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                      <label htmlFor="reg-section-select" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                        Select Your Section
                      </label>
                      <select
                        id="reg-section-select"
                        value={selectedSectionId}
                        onChange={(e) => setSelectedSectionId(e.target.value)}
                        disabled={isLoadingSections || registrationSections.length === 0}
                        required
                        className="w-full text-[13px] text-[#24150E] bg-transparent outline-none font-medium cursor-pointer disabled:opacity-60"
                      >
                        <option value="">
                          {isLoadingSections
                            ? 'Loading available sections...'
                            : registrationSections.length === 0
                            ? 'No sections available'
                            : 'Choose your section...'}
                        </option>
                        {registrationSections.map((sec) => (
                          <option key={sec.id} value={sec.id}>
                            Section {sec.name}
                            {sec.academicSession ? ` — ${sec.academicSession}` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  {!isLoadingSections && (sectionLoadError || registrationSections.length === 0) && (
                    <p className="px-2 text-[11px] font-medium text-[#C84B31] flex items-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {sectionLoadError ||
                          'No sections are currently available for this class. Please contact the institution.'}
                      </span>
                    </p>
                  )}
                </div>
              )}

              {/* Password */}
              <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                  <Lock className="w-4 h-4 stroke-[1.8]" />
                </div>
                <div className="flex-1 flex flex-col justify-center min-w-0">
                  <label htmlFor="reg-password" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                    Password
                  </label>
                  <input
                    id="reg-password"
                    type={showRegPassword ? 'text' : 'password'}
                    required
                    value={regPassword}
                    onChange={(e) => setRegPassword(e.target.value)}
                    placeholder="Password"
                    autoComplete="new-password"
                    className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setShowRegPassword(!showRegPassword)}
                  aria-label={showRegPassword ? 'Hide password' : 'Show password'}
                  className="p-1.5 text-[#8C7665] hover:text-[#3D291D] transition-colors cursor-pointer shrink-0"
                >
                  {showRegPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>

              {/* Confirm Password */}
              <div>
                <div
                  className={`w-full rounded-2xl bg-white border p-2.5 flex items-center gap-3.5 shadow-2xs transition-all ${
                    confirmRegPassword.length > 0 && confirmRegPassword !== regPassword
                      ? 'border-[#C84B31] focus-within:border-[#C84B31] focus-within:ring-2 focus-within:ring-[#C84B31]/15'
                      : 'border-[#E7D9CB] focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15'
                  }`}
                >
                  <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                    <Lock className="w-4 h-4 stroke-[1.8]" />
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0">
                    <label htmlFor="reg-confirm-password" className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1 cursor-pointer">
                      Confirm Password
                    </label>
                    <input
                      id="reg-confirm-password"
                      type={showConfirmRegPassword ? 'text' : 'password'}
                      required
                      value={confirmRegPassword}
                      onChange={(e) => setConfirmRegPassword(e.target.value)}
                      placeholder="Confirm Password"
                      autoComplete="new-password"
                      className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowConfirmRegPassword(!showConfirmRegPassword)}
                    aria-label={showConfirmRegPassword ? 'Hide confirm password' : 'Show confirm password'}
                    className="p-1.5 text-[#8C7665] hover:text-[#3D291D] transition-colors cursor-pointer shrink-0"
                  >
                    {showConfirmRegPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {confirmRegPassword.length > 0 && (
                  <p
                    className={`mt-1.5 px-1 text-[11px] font-medium flex items-center gap-1.5 ${
                      confirmRegPassword === regPassword ? 'text-[#557353]' : 'text-[#C84B31]'
                    }`}
                  >
                    {confirmRegPassword === regPassword ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Passwords match</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                        <span>Passwords do not match</span>
                      </>
                    )}
                  </p>
                )}
              </div>

              {/* Submit Register Button */}
              <button
                type="submit"
                disabled={
                  isLoading ||
                  isLoadingClasses ||
                  isLoadingSections ||
                  registrationClasses.length === 0 ||
                  (Boolean(selectedClassId) && registrationSections.length === 0)
                }
                className="w-full py-3.5 sm:py-4 mt-2 rounded-full bg-[#462D1D] hover:bg-[#341F12] text-white font-bold text-[15px] shadow-[0_8px_22px_rgba(70,45,29,0.32)] flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isLoading ? (
                  <span className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>
                    <span>Complete Registration & Open Portal</span>
                    <ArrowRight className="w-4 h-4 stroke-[2.2]" />
                  </>
                )}
              </button>

              {/* Switch back to Login */}
              <div className="pt-2 text-center text-xs text-[#806A56]">
                <span>Already registered? </span>
                <button
                  type="button"
                  onClick={() => switchAuthMode('login')}
                  className="font-bold text-[#462D1D] hover:underline cursor-pointer"
                >
                  Sign in here →
                </button>
              </div>
            </motion.form>
          )}
            </AnimatePresence>
          </div>
        ) : (
          /* ----------------------------------------------------------------- */
          /* MODE B: JOIN AS SUBJECT TEACHER (INVITATION CREDENTIAL WORKFLOW)   */
          /* ----------------------------------------------------------------- */
          <div className="w-full space-y-4 mt-5">

            {/* Step 2: Subject Confirmed & Teacher Account Registration */}
            {teacherClaimStep === 'register' && verifiedSubject && (
              <form onSubmit={handleTeacherRegistrationSubmit} className="w-full space-y-3.5 animate-in fade-in">
                {/* Verified Subject Offering Context Card */}
                <div className="p-3.5 bg-white border border-[#E7D9CB] rounded-2xl space-y-2.5 shadow-2xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="px-2 py-0.5 bg-[#462D1D] text-white font-mono text-[10px] font-bold rounded">
                      {verifiedSubject.code}
                    </span>
                    <span className="text-[11px] font-bold text-[#668064] bg-[#EAF2E9] px-2 py-0.5 rounded-full">
                      Verified Teacher Invitation
                    </span>
                  </div>
                  <h3 className="font-bold text-base text-[#38271C] leading-tight">
                    {verifiedSubject.name}
                  </h3>
                  <div className="grid grid-cols-2 gap-2 text-[11px] bg-[#FAF4EC] border border-[#EFE3D3] rounded-xl p-2.5">
                    <div>
                      <span className="text-[10px] uppercase tracking-wider text-[#806A56] block font-semibold">Class</span>
                      <span className="font-bold text-[#38271C]">{verifiedSubject.className || verifiedSubject.assignedClass || 'Assigned Class'}</span>
                    </div>
                    <div>
                      <span className="text-[10px] uppercase tracking-wider text-[#806A56] block font-semibold">Section</span>
                      <span className="font-bold text-[#38271C]">
                        {verifiedSubject.sectionName ? `Section ${verifiedSubject.sectionName}` : '—'}
                      </span>
                    </div>
                    {verifiedSubject.institutionName && (
                      <div className="col-span-2 pt-1 border-t border-[#E6D8C7]/70">
                        <span className="text-[10px] uppercase tracking-wider text-[#806A56] block font-semibold">Institution</span>
                        <span className="font-semibold text-[#493222]">{verifiedSubject.institutionName}</span>
                      </div>
                    )}
                  </div>
                  <div className="p-2 bg-[#EAF2E9] border border-[#C5DEC3] rounded-xl text-[11px] text-[#3D5C3B] font-semibold flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#557353] shrink-0" />
                    <span>
                      Registering as authorized Subject Teacher for {verifiedSubject.code} — {verifiedSubject.name}
                      {verifiedSubject.className && verifiedSubject.sectionName
                        ? ` (${verifiedSubject.className} · Section ${verifiedSubject.sectionName})`
                        : verifiedSubject.assignedClass
                        ? ` (${verifiedSubject.assignedClass})`
                        : ''}.
                    </span>
                  </div>
                </div>

                {/* Teacher Full Name */}
                <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                  <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                    <User className="w-4 h-4 stroke-[1.8]" />
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                    <label className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1">
                      Faculty / Teacher Full Name
                    </label>
                    <input
                      type="text"
                      required
                      value={teacherFullName}
                      onChange={(e) => setTeacherFullName(e.target.value)}
                      placeholder="e.g. Dr. Muhammad Asim"
                      className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                    />
                  </div>
                </div>

                {/* Teacher Email */}
                <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                  <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                    <Mail className="w-4 h-4 stroke-[1.8]" />
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                    <label className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1">
                      Faculty / Personal Email
                    </label>
                    <input
                      type="email"
                      required
                      value={teacherEmail}
                      onChange={(e) => setTeacherEmail(e.target.value)}
                      placeholder="teacher@awkum.edu.pk"
                      className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                    />
                  </div>
                </div>

                {/* Teacher WhatsApp Phone Number (Required for CR Session Attendance Integration) */}
                <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                  <div className="w-10 h-10 rounded-xl bg-[#EAF2E9] text-[#25D366] flex items-center justify-center shrink-0">
                    <Phone className="w-4 h-4 stroke-[2]" />
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0 pr-2">
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-[11px] font-semibold text-[#3D291D] leading-none">
                        Teacher WhatsApp Number <span className="text-[#C84B31]">*</span>
                      </label>
                      <span className="text-[10px] text-[#668064] font-medium">For attendance reports</span>
                    </div>
                    <input
                      type="tel"
                      required
                      value={teacherWhatsApp}
                      onChange={(e) => setTeacherWhatsApp(e.target.value)}
                      placeholder="e.g. 03001234567 or +923001234567"
                      className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                    />
                  </div>
                </div>

                {/* Teacher Password */}
                <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                  <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                    <Lock className="w-4 h-4 stroke-[1.8]" />
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0">
                    <label className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1">
                      New Account Password
                    </label>
                    <input
                      type={showTeacherPassword ? 'text' : 'password'}
                      required
                      value={teacherPassword}
                      onChange={(e) => setTeacherPassword(e.target.value)}
                      placeholder="Min 6 characters"
                      className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowTeacherPassword(!showTeacherPassword)}
                    className="p-1.5 text-[#8C7665] hover:text-[#3D291D] transition-colors cursor-pointer shrink-0"
                  >
                    {showTeacherPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>

                {/* Confirm Teacher Password */}
                <div className="w-full rounded-2xl bg-white border border-[#E7D9CB] p-2.5 flex items-center gap-3.5 shadow-2xs focus-within:border-[#462D1D] focus-within:ring-2 focus-within:ring-[#462D1D]/15 transition-all">
                  <div className="w-10 h-10 rounded-xl bg-[#F6EDE4] flex items-center justify-center shrink-0 text-[#543925]">
                    <Lock className="w-4 h-4 stroke-[1.8]" />
                  </div>
                  <div className="flex-1 flex flex-col justify-center min-w-0">
                    <label className="block text-[11px] font-semibold text-[#3D291D] leading-none mb-1">
                      Confirm Password
                    </label>
                    <input
                      type={showTeacherPassword ? 'text' : 'password'}
                      required
                      value={teacherConfirmPassword}
                      onChange={(e) => setTeacherConfirmPassword(e.target.value)}
                      placeholder="Re-enter password"
                      className="w-full text-[13px] text-[#24150E] placeholder-[#9E8B7B] bg-transparent outline-none font-normal"
                    />
                  </div>
                </div>

                {/* Complete Registration Button */}
                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3.5 sm:py-4 mt-2 rounded-full bg-[#462D1D] hover:bg-[#341F12] text-white font-bold text-[15px] shadow-[0_8px_22px_rgba(70,45,29,0.32)] flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-60"
                >
                  {isLoading ? (
                    <span className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  ) : (
                    <>
                      <span>Register & Unlock Teacher Workspace</span>
                      <ArrowRight className="w-4 h-4 stroke-[2.2]" />
                    </>
                  )}
                </button>

                <div className="text-center pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setTeacherClaimStep('verify');
                      setErrorMessage('');
                    }}
                    className="text-xs font-semibold text-[#806A56] hover:text-[#462D1D] hover:underline cursor-pointer"
                  >
                    ← Enter different invitation credentials
                  </button>
                </div>
              </form>
            )}

            {/* Step 3: Teacher Email Verification Pending */}
            {teacherClaimStep === 'verification_pending' && (
              <div className="w-full space-y-4 bg-white border border-[#E7D9CB] p-6 rounded-3xl text-center shadow-xs animate-in zoom-in-95">
                <div className="w-16 h-16 rounded-3xl bg-[#EAF2E9] border border-[#C5DEC3] text-[#668064] flex items-center justify-center mx-auto shadow-inner">
                  <Mail className="w-8 h-8 animate-bounce" />
                </div>

                <div className="space-y-1">
                  <h3 className="font-bold text-base text-[#38271C]">
                    Verify Your Faculty Email Address
                  </h3>
                  <p className="text-xs text-[#806A56] leading-relaxed max-w-sm mx-auto">
                    A Firebase email verification link has been sent to:
                  </p>
                  <p className="font-mono text-xs font-bold text-[#462D1D] bg-[#F8F0E5] px-3 py-1.5 rounded-xl inline-block mt-1">
                    {teacherEmail}
                  </p>
                </div>

                <p className="text-[11px] text-[#806A56] leading-relaxed">
                  The invitation is currently reserved for you. Please check your inbox (and Spam folder), click the verification link, and then click below to activate your teacher portal.
                </p>

                <div className="space-y-2.5 pt-2">
                  <button
                    type="button"
                    onClick={handleCheckTeacherVerification}
                    disabled={isCheckingTeacherVerification}
                    className="w-full py-3.5 px-4 bg-[#462D1D] hover:bg-[#341F12] text-white text-xs font-bold rounded-2xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-md disabled:opacity-60"
                  >
                    {isCheckingTeacherVerification ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Checking Verification...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        <span>I Have Verified My Email</span>
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleResendTeacherVerificationEmail}
                    disabled={isLoading || teacherResendCooldown > 0}
                    className="w-full py-2.5 px-4 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-xs font-semibold text-[#806A56] hover:text-[#38271C] rounded-2xl border border-[#E6D8C7] transition-all cursor-pointer disabled:opacity-50"
                  >
                    {teacherResendCooldown > 0 ? (
                      <span className="flex items-center justify-center gap-1.5">
                        <Clock className="w-3.5 h-3.5" />
                        <span>Resend link in {teacherResendCooldown}s</span>
                      </span>
                    ) : (
                      <span className="flex items-center justify-center gap-1.5">
                        <Send className="w-3.5 h-3.5" />
                        <span>Resend Verification Email</span>
                      </span>
                    )}
                  </button>
                </div>

                <div className="pt-2 text-center">
                  <button
                    type="button"
                    onClick={() => {
                      setTeacherClaimStep('verify');
                      setErrorMessage('');
                    }}
                    className="text-xs font-semibold text-[#806A56] hover:text-[#462D1D] hover:underline cursor-pointer"
                  >
                    ← Start Over / Enter Different Code
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

      </div>

      {/* 6. BOTTOM CAMPUS BUILDING & FLUID OVERLAPPING WAVES (Exact match to reference mockup) */}
      {branding.bottomImageEnabled && (branding.bottomImageUrl || '/images/awkum-campus-building.jpg') && (
        <div className="w-full relative mt-auto overflow-hidden pointer-events-none select-none z-10 flex flex-col justify-end">
          
          {/* Building image container without waves */}
          <div className="relative w-full">
            {/* Soft top-edge feather blend into canvas */}
            <div className="absolute inset-x-0 top-0 h-10 sm:h-14 bg-linear-to-b from-[#FBF6EE] to-transparent z-10 pointer-events-none" />

            <img
              src={branding.bottomImageUrl || '/images/awkum-campus-building.jpg'}
              alt="AWKUM Campus Building"
              className="w-full h-auto min-h-[260px] sm:min-h-[340px] md:min-h-[420px] max-h-[64vh] object-cover object-bottom block"
              style={{
                transform:
                  branding.bottomImageScale && branding.bottomImageScale !== 100
                    ? `scale(${branding.bottomImageScale / 100})`
                    : undefined,
                transformOrigin: 'bottom center',
              }}
              onError={(e) => {
                (e.currentTarget as HTMLElement).style.display = 'none';
              }}
            />
          </div>
        </div>
      )}

      {/* Forgot Password Modal */}
      {showForgotModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-sm w-full shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-bold text-sm text-[#38271C]">
                Reset Your Password
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowForgotModal(false);
                  setForgotSent(false);
                  setForgotEmail('');
                }}
                className="p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {forgotSent ? (
              <div className="py-4 text-center space-y-2">
                <div className="w-10 h-10 rounded-full bg-[#EAF2E9] text-[#668064] flex items-center justify-center mx-auto">
                  <Check className="w-5 h-5" />
                </div>
                <h4 className="text-xs font-bold text-[#38271C]">
                  Instructions Sent
                </h4>
                <p className="text-[11px] text-[#806A56] leading-relaxed">
                  If an account exists for <span className="font-semibold">{forgotEmail}</span>,
                  password recovery steps have been dispatched.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setShowForgotModal(false);
                    setForgotSent(false);
                    setForgotEmail('');
                  }}
                  className="mt-3 px-4 py-1.5 bg-[#462D1D] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Done
                </button>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (forgotEmail.trim()) {
                    setForgotSent(true);
                  }
                }}
                className="space-y-3"
              >
                <p className="text-[11px] text-[#806A56] leading-relaxed">
                  Enter your official university email to receive a password reset link.
                </p>
                <div>
                  <input
                    type="email"
                    required
                    value={forgotEmail}
                    onChange={(e) => setForgotEmail(e.target.value)}
                    placeholder="student@gmail.com"
                    className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#462D1D]"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowForgotModal(false)}
                    className="px-3 py-1.5 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-1.5 bg-[#462D1D] hover:bg-[#341F12] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer"
                  >
                    Send Link
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

    </div>
  );
};
