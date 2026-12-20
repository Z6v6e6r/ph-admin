import { IsString, Matches } from 'class-validator';

export class ConfirmMaxStationContactDto {
  @IsString()
  @Matches(/^[1-9]\d{0,18}$/)
  externalUserId!: string;

  @IsString()
  @Matches(/^[1-9]\d{0,18}$/)
  externalChatId!: string;

  @IsString()
  @Matches(/^max-contact-[a-f0-9]{64}$/)
  externalMessageId!: string;

  @IsString()
  @Matches(/^[1-9]\d{10,14}$/)
  phone!: string;
}
