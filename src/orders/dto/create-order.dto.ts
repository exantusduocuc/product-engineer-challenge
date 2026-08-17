import { IsInt, IsArray, ArrayMinSize, ValidateNested, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class OrderItemDto {
  // productId is a foreign key and quantity is a unit count — both are
  // always whole numbers. @IsNumber() alone accepted decimals like 1.5,
  // which passed validation and then crashed with a raw Postgres error
  // once they reached an integer column (INVESTIGATION.md issue #10).
  @IsInt()
  productId: number;

  @IsInt()
  @Min(1)
  quantity: number;
}

export class CreateOrderDto {
  @IsInt()
  userId: number;

  @IsArray()
  // Without a minimum, `items: []` passed validation and created a
  // pointless order with no products and total $0 (INVESTIGATION.md
  // issue #14).
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items: OrderItemDto[];
}
