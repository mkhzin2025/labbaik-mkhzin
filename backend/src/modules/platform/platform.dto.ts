import { IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';

export class CreateTenantDto {
  @IsString() @MinLength(2) @MaxLength(120)
  organizationName: string;

  @IsString() @MinLength(2) @MaxLength(120)
  ownerFullName: string;

  @IsEmail()
  ownerEmail: string;

  @IsString() @MinLength(8) @MaxLength(128)
  ownerPassword: string;

  @IsOptional() @IsString() @MaxLength(20)
  ownerPhone?: string;

  @IsOptional() @IsString() @MaxLength(120)
  branchName?: string;

  @IsOptional() @IsUUID()
  planId?: string;

  /** Trial length; omitted = the plan's own trial days (14 when the plan has none). */
  @IsOptional() @IsInt() @Min(1) @Max(365)
  trialDays?: number;
}

export class SetTenantSubscriptionDto {
  @IsUUID()
  planId: string;

  @IsIn(['trialing', 'active', 'suspended'])
  status: 'trialing' | 'active' | 'suspended';

  /** trialing: trial length. active: period length (omitted = one month). Ignored for suspended. */
  @IsOptional() @IsInt() @Min(1) @Max(365)
  days?: number;
}
