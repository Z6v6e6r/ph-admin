import { Type } from 'class-transformer';
import { ArrayMaxSize, Equals, IsArray, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { MessageAttachmentDto } from '../../common/messages/message-attachment.dto';

export class StationEventDto {
  @Equals('STATION')
  dialogScope!: 'STATION';

  @Matches(/^7[0-9]{10}$/)
  phone!: string;

  @Matches(/^phub:[a-f0-9]{48}$/)
  externalMessageId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  stationId!: string;

  @IsString()
  @MaxLength(160)
  stationName!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  text!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => MessageAttachmentDto)
  attachments?: MessageAttachmentDto[];
}
