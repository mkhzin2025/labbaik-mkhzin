import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { UsersModule } from '../users/users.module';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PlatformJwtStrategy } from './strategies/platform-jwt.strategy';
import { SmsService } from './sms.service';
import { OrganizationsModule } from '../organizations/organizations.module';
import { StoresModule } from '../stores/stores.module';
import { MetaWhatsAppModule } from '../meta-whatsapp/meta-whatsapp.module';

@Module({
  imports: [
    UsersModule,
    OrganizationsModule,
    StoresModule,
    MetaWhatsAppModule,
    PassportModule,
    ConfigModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET') || 'LABBAIK_SECRET_2026',
        signOptions: { 
          expiresIn: (configService.get<string>('JWT_EXPIRATION') || '1d') as any,
        },
      }),
    }),
  ],
  providers: [AuthService, JwtStrategy, PlatformJwtStrategy, SmsService],
  controllers: [AuthController],
  exports: [AuthService],
})
export class AuthModule {}
