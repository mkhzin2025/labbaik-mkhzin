import { ForbiddenException, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../users/users.service';
import { RegisterDto, LoginDto } from './dto/auth.dto';
import * as bcrypt from 'bcrypt';
import { OrganizationsService } from '../organizations/organizations.service';
import { StoresService } from '../stores/stores.service';
import { memberRoleOf } from '../organizations/roles';
import { User, UserRole } from '../users/entities/user.entity';
import { PLATFORM_SCOPE } from './platform-scope';
import { SmsService } from './sms.service';
import { LoginOtpStore, maskPhone, OTP_RESEND_SECONDS, OTP_TTL_MINUTES } from './login-otp';
import { MetaWhatsAppService } from '../meta-whatsapp/meta-whatsapp.service';
import type { LoginCodeChannel } from './dto/auth.dto';

/** Same default as trial requests: the organization that runs the platform (its WhatsApp number). */
const DEFAULT_PLATFORM_ORG_ID = '035622f8-9605-4f7c-a04b-aa69c9aa3948';

/** Marks the short-lived token that only lets a support employee finish signing in. */
export const LOGIN_OTP_PURPOSE = 'login-otp';

@Injectable()
export class AuthService {
  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly organizationsService: OrganizationsService,
    private readonly storesService: StoresService,
    private readonly smsService: SmsService,
    private readonly metaWhatsApp: MetaWhatsAppService,
    private readonly config: ConfigService,
  ) {}

  /**
   * The super admin has no organization, so its WhatsApp code is sent from the platform's own number
   * (PLATFORM_OTP_ORG_ID, else the first TRIAL_REQUESTS_ORG_IDS). Sending only: the account gets no access to it.
   */
  private platformOtpOrganizationId() {
    const configured = this.config.get<string>('PLATFORM_OTP_ORG_ID') || this.config.get<string>('TRIAL_REQUESTS_ORG_IDS') || DEFAULT_PLATFORM_ORG_ID;
    return configured.split(',').map((id) => id.trim()).find(Boolean) || null;
  }

  private readonly otp = new LoginOtpStore();

  async register(registerDto: RegisterDto) {
    const { email, password, fullName, organizationName, branchName, phoneNumber } = registerDto;
    
    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // Create user
    const user = await this.usersService.create({
      email,
      password: hashedPassword,
      fullName,
    });

    // Create custom organization for this new tenant
    const organization = await this.organizationsService.createForUser(user.id, organizationName);

    // Create default initial branch for the organization
    const store = await this.storesService.createBranch(
      {
        name: branchName?.trim() || 'الفرع الرئيسي',
        phoneNumber: phoneNumber?.trim() || undefined,
        description: `الفرع الرئيسي لـ ${organization.name}`,
      },
      user,
      organization.id,
    );

    const token = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      role: user.role,
      organizationId: organization.id,
    });

    const userResponse: any = { ...user };
    delete userResponse.password;

    return { user: userResponse, organization, store, token };
  }

  async login(loginDto: LoginDto) {
    const { email, password } = loginDto;
    const user = await this.usersService.findByEmail(email);

    if (!user || !(await bcrypt.compare(password, user.password))) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // The platform operator has no organization: never look one up (that would create a workspace for it).
    if (user.role === UserRole.SUPER_ADMIN) {
      if (!user.phoneNumber) return this.platformSession(user);
      await this.sendCode(user.id, user.phoneNumber, 'sms', null);
      return this.otpChallenge(user);
    }

    const { organization, membership } = await this.organizationsService.getMembership(user.id);
    if (memberRoleOf(membership.role) !== 'support') return this.session(user, organization);

    // Support staff confirm every sign-in with a code sent to their own mobile.
    if (!user.phoneNumber) {
      throw new ForbiddenException('لا يوجد رقم جوال مسجّل لحسابك لإرسال رمز التحقق. اطلب من مدير الفريق إضافته من صفحة «الفريق».');
    }
    await this.sendCode(user.id, user.phoneNumber, 'sms', organization.id);
    return this.otpChallenge(user);
  }

  private otpChallenge(user: User) {
    return {
      otpRequired: true,
      challenge: this.jwtService.sign({ sub: user.id, purpose: LOGIN_OTP_PURPOSE }, { expiresIn: `${OTP_TTL_MINUTES * 2}m` }),
      phone: maskPhone(user.phoneNumber!),
      resendIn: OTP_RESEND_SECONDS,
      channel: 'sms' as LoginCodeChannel,
    };
  }

  async verifyLoginCode(challenge: string, code: string) {
    const user = await this.challengeUser(challenge);
    const result = this.otp.verify(user.id, code);
    if (result === 'wrong') throw new UnauthorizedException('رمز التحقق غير صحيح.');
    if (result === 'locked') throw new UnauthorizedException('أدخلت رمزًا خاطئًا عدة مرات. ارجع وسجّل الدخول من جديد.');
    if (result === 'expired') throw new UnauthorizedException('انتهت صلاحية الرمز. اطلب رمزًا جديدًا.');
    if (user.role === UserRole.SUPER_ADMIN) return this.platformSession(user);
    const { organization } = await this.organizationsService.getMembership(user.id);
    return this.session(user, organization);
  }

  async resendLoginCode(challenge: string, channel: LoginCodeChannel = 'sms') {
    const user = await this.challengeUser(challenge);
    if (!user.phoneNumber) throw new ForbiddenException('لا يوجد رقم جوال مسجّل لحسابك.');
    if (user.role === UserRole.SUPER_ADMIN) {
      await this.sendCode(user.id, user.phoneNumber, channel, this.platformOtpOrganizationId());
      return { phone: maskPhone(user.phoneNumber), resendIn: OTP_RESEND_SECONDS, channel };
    }
    const { organization } = await this.organizationsService.getMembership(user.id);
    await this.sendCode(user.id, user.phoneNumber, channel, organization.id);
    return { phone: maskPhone(user.phoneNumber), resendIn: OTP_RESEND_SECONDS, channel };
  }

  /** A new code by SMS or by WhatsApp (the organization's connected number); either replaces the previous code. */
  private async sendCode(userId: string, phoneNumber: string, channel: LoginCodeChannel, organizationId: string | null) {
    const wait = this.otp.waitSeconds(userId);
    if (wait > 0) throw new HttpException(`انتظر ${wait} ثانية قبل طلب رمز جديد.`, HttpStatus.TOO_MANY_REQUESTS);
    const code = this.otp.issue(userId);
    if (channel === 'whatsapp') {
      if (!organizationId) throw new ForbiddenException('لا يوجد رقم واتساب لإرسال الرمز. استخدم الرسالة النصية.');
      await this.metaWhatsApp.sendLoginOtp(organizationId, phoneNumber, code);
    } else {
      await this.smsService.send(phoneNumber, `رمز الدخول إلى تيل بوت: ${code}\nصالح لمدة ${OTP_TTL_MINUTES} دقائق. لا تشاركه مع أحد.`);
    }
  }

  private async challengeUser(challenge: string) {
    let payload: { sub?: string; purpose?: string };
    try {
      payload = this.jwtService.verify(String(challenge || ''));
    } catch {
      throw new UnauthorizedException('انتهت جلسة التحقق. سجّل الدخول من جديد.');
    }
    const user = payload.purpose === LOGIN_OTP_PURPOSE && payload.sub ? await this.usersService.findById(payload.sub) : null;
    if (!user) throw new UnauthorizedException('انتهت جلسة التحقق. سجّل الدخول من جديد.');
    return user;
  }

  /** A platform-console session: no organization, refused by every tenant route (see JwtStrategy). */
  private platformSession(user: User) {
    const token = this.jwtService.sign({ sub: user.id, email: user.email, role: user.role, scope: PLATFORM_SCOPE });
    const userResponse: any = { ...user };
    delete userResponse.password;
    return { user: userResponse, platform: true, token };
  }

  private session(user: User, organization: { id: string }) {
    const token = this.jwtService.sign({ sub: user.id, email: user.email, role: user.role, organizationId: organization.id });
    const userResponse: any = { ...user };
    delete userResponse.password;
    return { user: userResponse, organization, token };
  }
}
