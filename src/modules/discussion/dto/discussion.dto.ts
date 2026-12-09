import { IsBoolean, IsNotEmpty, IsNumber, IsOptional, IsString } from 'class-validator';

export class CreateThreadDto {
  @IsString()
  @IsNotEmpty()
  title: string;

  @IsString()
  @IsNotEmpty()
  content: string;

  @IsOptional()
  @IsString()
  lessonId?: string;

  @IsOptional()
  @IsNumber()
  videoTimeSeconds?: number;

  @IsOptional()
  @IsBoolean()
  isPrivate?: boolean;

  @IsOptional()
  @IsBoolean()
  isAnnouncement?: boolean;

  @IsOptional()
  @IsBoolean()
  isPinned?: boolean;
}

export class AddReplyDto {
  @IsString()
  @IsNotEmpty()
  content: string;
}
