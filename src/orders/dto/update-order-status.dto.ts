import { IsEnum } from 'class-validator';
import { OrderStatus } from '../order.entity';

// The controller previously took `status` as a raw @Body() field typed
// `OrderStatus` in TypeScript only — that annotation isn't checked at
// runtime, so any string passed validation and crashed with a raw Postgres
// "invalid input value for enum" error once it reached the enum column
// (INVESTIGATION.md issue #12). This DTO validates it's an actual member of
// the enum before it ever reaches the database.
export class UpdateOrderStatusDto {
  @IsEnum(OrderStatus)
  status: OrderStatus;
}
