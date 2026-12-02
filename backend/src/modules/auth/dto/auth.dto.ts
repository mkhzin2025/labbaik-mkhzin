import { IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { examples } from '../../../common/swagger/api-examples';

export class RegisterDto {
  @ApiProperty({ example: examples.auth.register.email })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({ example: examples.auth.register.password, minLength: 6 })
  @IsString()
  @IsNotEmpty()
  @MinLength(6)
  password: string;

  @ApiProperty({ example: examples.auth.register.fullName })
  @IsString()
  @IsNotEmpty()
  fullName: string;

  @ApiProperty({ example: 'مؤسسة الحلول التقنية', required: false })
  @IsString()
  @IsOptional()
  organizationName?: string;

  @ApiProperty({ example: 'الفرع الرئيسي', required: false })
  @IsString()
  @IsOptional()
  branchName?: string;

  @ApiProperty({ example: '+966500000000', required: false })
  @IsString()
  @IsOptional()
  phoneNumber?: string;
}

export class LoginDto {
  @ApiProperty({ example: examples.auth.login.email })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({ example: examples.auth.login.password })
  @IsString()
  @IsNotEmpty()
  password: string;
}

export class VerifyLoginCodeDto {
  @ApiProperty({ description: 'The challenge returned by POST /auth/login when otpRequired is true.' })
  @IsString()
  @IsNotEmpty()
  challenge: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @IsNotEmpty()
  code: string;
}

export const LOGIN_CODE_CHANNELS = ['sms', 'whatsapp'] as const;
export type LoginCodeChannel = (typeof LOGIN_CODE_CHANNELS)[number];

export class ResendLoginCodeDto {
  @ApiProperty({ description: 'The challenge returned by POST /auth/login when otpRequired is true.' })
  @IsString()
  @IsNotEmpty()
  challenge: string;

  @ApiProperty({ enum: LOGIN_CODE_CHANNELS, required: false, default: 'sms', description: 'Where to send the new code.' })
  @IsOptional()
  @IsIn(LOGIN_CODE_CHANNELS)
  channel?: LoginCodeChannel;
}
