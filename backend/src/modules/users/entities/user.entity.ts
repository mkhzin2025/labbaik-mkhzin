import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

export enum UserRole {
  ADMIN = 'admin',
  EMPLOYEE = 'employee',
  /**
   * Tael Bot platform operator. Belongs to no organization and signs in only to the platform console
   * (/platform): its token is refused by every tenant route, so it never sees a tenant's conversations,
   * customers, channels or webhooks. Created with scripts/super-admin/seed.js, never through the API.
   */
  SUPER_ADMIN = 'super_admin',
}

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  email: string;

  @Column({ select: false }) // Hide password by default for security
  password: string;

  @Column()
  fullName: string;

  /** Mobile number (9665XXXXXXXX) that receives the login code for support staff. */
  @Column({ type: 'varchar', length: 20, nullable: true })
  phoneNumber: string | null;

  @Column({
    type: 'enum',
    enum: UserRole,
    default: UserRole.ADMIN,
  })
  role: UserRole;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
