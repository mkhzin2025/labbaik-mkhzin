import { Injectable, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from './entities/user.entity';
import * as bcrypt from 'bcrypt';

/** Emails are compared case-insensitively everywhere: `Owner@x.com` and `owner@x.com` are one identity. */
export const normalizeEmail = (email: string) => String(email || '').trim().toLowerCase();

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    const raw = String(email || '').trim();
    // Case-insensitive, so legacy rows stored with capitals still sign in. If legacy case-variant
    // duplicates exist, prefer the exact spelling, then the oldest account.
    return this.userRepository
      .createQueryBuilder('u')
      .addSelect('u.password')
      .where('LOWER(u.email) = :email', { email: normalizeEmail(raw) })
      .orderBy('CASE WHEN u.email = :raw THEN 0 ELSE 1 END', 'ASC')
      .addOrderBy('u.createdAt', 'ASC')
      .setParameter('raw', raw)
      .getOne();
  }

  /** How many accounts share this email ignoring case (more than one only for legacy duplicates). */
  async countByEmailIgnoringCase(email: string): Promise<number> {
    return this.userRepository
      .createQueryBuilder('u')
      .where('LOWER(u.email) = :email', { email: normalizeEmail(email) })
      .getCount();
  }

  async create(userData: Partial<User>): Promise<User> {
    if (!userData.email) {
      throw new Error('Email is required to create a user');
    }
    const email = normalizeEmail(userData.email);
    if (await this.countByEmailIgnoringCase(email)) {
      throw new ConflictException('Email already exists');
    }
    const user = this.userRepository.create({ ...userData, email });
    return this.userRepository.save(user);
  }

  async findById(id: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  async update(id: string, updateData: any): Promise<User> {
    const user = await this.findById(id);
    if (!user) throw new Error('User not found');

    if (updateData.email !== undefined) {
      updateData.email = normalizeEmail(updateData.email);
      if (updateData.email !== normalizeEmail(user.email)) {
        const taken = await this.userRepository
          .createQueryBuilder('u')
          .where('LOWER(u.email) = :email AND u.id <> :id', { email: updateData.email, id })
          .getCount();
        if (taken) throw new ConflictException('Email already exists');
      }
    }

    if (updateData.password) {
      updateData.password = await bcrypt.hash(updateData.password, 10);
    }

    Object.assign(user, updateData);
    return this.userRepository.save(user);
  }
}
