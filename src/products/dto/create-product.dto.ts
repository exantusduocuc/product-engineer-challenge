import { IsString, IsNumber, IsInt, IsOptional, Min } from 'class-validator';

export class CreateProductDto {
  @IsString()
  name: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsNumber()
  @Min(0)
  price: number;

  @IsInt()
  @Min(0)
  @IsOptional()
  stock?: number;

  // categoryId is a foreign key, always a whole number — @IsNumber() alone
  // accepts decimals like 1.5, which pass validation and then crash with a
  // raw Postgres error when TypeORM tries to write them into an integer
  // column (INVESTIGATION.md issue #10).
  @IsInt()
  @IsOptional()
  categoryId?: number;
}

export class CreateCategoryDto {
  @IsString()
  name: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsInt()
  @IsOptional()
  parentId?: number;
}
